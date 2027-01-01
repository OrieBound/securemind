/**
 * @vitest-environment happy-dom
 */
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InferenceSettings } from "@/components/app/inference-settings";
import { ModelCatalogProvider } from "@/components/app/model-catalog";
import type { ComplexityTiersBind } from "@/components/app/complexity-tiers-editor";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const tiers = { modelSelectionMode: "auto" } as ComplexityTiersBind;
const reply = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

const STATUS = {
  canEdit: true,
  role: "admin",
  externalRiskAckAt: "2027-01-01",
  primaryProvider: "auto",
  keys: [],
  aws: { allowRealAws: false, lockedByEnvironment: false, availableProfiles: [] },
};

const view = () => render(
  <ModelCatalogProvider>
    <InferenceSettings complexityTiers={tiers} />
  </ModelCatalogProvider>,
);

describe("Settings loading", () => {
  it("shows an error with Retry when settings can't load", async () => {
    const fetchMock = vi.fn(() => reply({}, 500));
    vi.stubGlobal("fetch", fetchMock);
    view();
    expect(await screen.findByText("Could not load provider settings.")).toBeTruthy();
    fetchMock.mockImplementation(() => reply({}, 500));
    fireEvent.click(screen.getByText("Retry"));
    await waitFor(() => expect(screen.getByText("Could not load provider settings.")).toBeTruthy());
  });

  it("asks the server how many Bedrock models a check would test", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url.startsWith("/api/settings/providers")) {
        return reply({
          ...STATUS,
          edition: "cloud",
          aws: { ...STATUS.aws, allowRealAws: true, source: "instance-role" },
        });
      }
      if (url === "/api/models/verify-setup") {
        expect(JSON.parse(String(init?.body))).toEqual({ provider: "bedrock", countOnly: true });
        return reply({ done: false, stopped: false, remaining: 3 });
      }
      return reply({ groq: [], bedrock: [], ollama: [], openai: [], anthropic: [], google: [], xai: [], errors: [] });
    });
    vi.stubGlobal("fetch", fetchMock);
    view();
    fireEvent.click(await screen.findByRole("button", { name: /^Amazon Bedrock/ }));
    expect(await screen.findByText(/tries 3 models, once each. AWS charges/)).toBeTruthy();
  });

  it("never calls unread keys or an unloaded list 'not configured'", async () => {
    vi.stubGlobal("fetch", vi.fn((url: string) =>
      url.startsWith("/api/settings/providers") ? reply({ ...STATUS, keysUnavailable: true }) : reply({}, 500)));
    view();
    expect(await screen.findByText(/They haven't been deleted/)).toBeTruthy();
    expect(screen.getAllByText("Couldn't read keys").length).toBeGreaterThan(0);
    expect(screen.queryByText("Not configured")).toBeNull();
    expect(screen.queryByText(/Connect a vendor key/)).toBeNull();
    expect((screen.getByPlaceholderText(/Paste a vendor API key/) as HTMLInputElement).disabled).toBe(true);
  });
});
