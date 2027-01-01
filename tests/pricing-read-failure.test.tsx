// @vitest-environment happy-dom
/**
 * Saved prices that cannot be read must not look like "none": the price screen would save that.
 */

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const created = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock("@/lib/runtime-env", () => ({ isHostedRuntime: () => false }));
vi.mock("@/lib/instance-config-hosted", () => ({ hostedInstanceConfig: vi.fn() }));
vi.mock("@/lib/db", () => ({
  db: { inferenceEvent: { create: async ({ data }: { data: Record<string, unknown> }) => created.push(data) } },
}));
vi.mock("@/lib/workspaces/store", () => ({ usesHostedAppStore: () => false }));
vi.mock("@/lib/workspaces/hosted-dynamo", () => ({ hostedAppStore: () => ({}) }));
vi.mock("@/lib/models/catalog", () => ({ getModelCatalogCached: async () => ({ groq: [] }) }));
vi.mock("@/lib/identity", () => ({
  getIdentity: async () => ({ userId: "admin-1", role: "admin", groups: ["Admin"] }),
  identityErrorResponse: () => null,
}));

import { getPricingRateOverrides } from "@/lib/pricing/rate-overrides-store";
import { recordInferenceEvent } from "@/lib/analytics/write";
import { GET } from "@/app/api/settings/pricing/route";
import { RateTableEditor } from "@/components/analytics/rate-table-editor";

let dir: string;
const file = () => join(dir, "prices.json");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prices-"));
  vi.stubEnv("PRICING_OVERRIDES_FILE", file());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  created.length = 0;
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

describe("local price file", () => {
  it("is none when missing", async () => {
    expect(await getPricingRateOverrides()).toEqual({});
  });

  it.each(["{ not json", "[1]", ""])("is a failed read when it holds %j", async text => {
    writeFileSync(file(), text);
    await expect(getPricingRateOverrides()).rejects.toThrow();
    const res = await GET(new NextRequest("http://localhost/api/settings/pricing"));
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Couldn't load your prices" });
  });

  it("does not stop a chat turn being priced at list rates", async () => {
    writeFileSync(file(), "{ not json");
    await recordInferenceEvent({
      userId: "alice", provider: "groq", model: "llama-3.1-8b-instant", tier: "Light",
      status: "ok", promptTokens: 1_000_000, completionTokens: 0,
    });
    expect(created[0]!.estimatedCostUsd).toBeGreaterThan(0);
    expect(console.warn).toHaveBeenCalled();
  });
});

describe("price screen", () => {
  it("offers Retry and no Save after a failed load", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: "x" }, { status: 503 }))
      .mockResolvedValue(Response.json({
        rates: [], overrideCount: 0, canEdit: true, pricing: { version: "v", effective: "d" },
      }));
    vi.stubGlobal("fetch", fetcher);
    render(<RateTableEditor />);
    await screen.findByText("Couldn't load your prices");
    expect(screen.queryByRole("button", { name: "Save rates" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: "Save rates" });
  });
});
