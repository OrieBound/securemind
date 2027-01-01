/**
 * Approved models stay approved: Bedrock scope ignores the caller, unreadable keys change nothing,
 * parallel hosted writes all survive, and the Bedrock bulk check is gated.
 */

import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const state = vi.hoisted(() => ({
  row: {} as Record<string, unknown>,
  caller: null as null | { accountId: string; roleName: string },
  stored: {} as Record<string, unknown>,
  canUseBedrock: true,
  key: "key-one" as string | null,
}));
const listOpenAIModels = vi.hoisted(() => vi.fn());
const streamBedrockChat = vi.hoisted(() => vi.fn());

vi.mock("@/lib/runtime-env", () => ({ isHostedRuntime: () => true, runtimeEdition: () => "cloud" }));
vi.mock("@/lib/instance-config-hosted", () => ({
  hostedInstanceConfig: () => ({
    get: async () => structuredClone(state.stored),
    // Like the real store: a function is applied to the row as it is at write time.
    merge: async (partial: unknown) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      const next = typeof partial === "function" ? partial(structuredClone(state.stored)) : partial;
      Object.assign(state.stored, next);
    },
  }),
}));
vi.mock("@/lib/instance-config", () => ({
  getInstanceConfig: async () => state.row,
  getInstanceAwsStatus: async () => ({ profile: null, region: "us-east-1", caller: state.caller }),
  instanceCanUseBedrock: async () => state.canUseBedrock,
  resolveRuntimeSecrets: async () => ({ groqApiKey: null, externalRiskAcknowledged: true }),
}));
vi.mock("@/lib/models/vendor-secrets", () => ({
  resolveVendorApiKey: async (kind: string) => (kind === "openai" ? state.key : null),
}));
vi.mock("@/lib/models/openai", () => ({ listOpenAIModels, streamOpenAIChat: vi.fn() }));
vi.mock("@/lib/models/bedrock", () => ({ streamBedrockChat }));
vi.mock("@/lib/identity", () => ({
  getIdentity: async () => ({ userId: "admin-1", role: "admin", groups: ["Admin"] }),
  identityErrorResponse: () => null,
}));
vi.mock("@/lib/roles", () => ({ requireAdmin: () => {} }));
// The SDK is not reachable in tests, so Bedrock listing falls back to the built-in Nova list.
vi.mock("@/lib/aws-credentials", () => ({ withRealAwsEndpoints: async () => { throw new Error("offline"); } }));

const pass = (scope: string) => ({ verification: { ok: true, scope, checkedAt: "2026-01-01T00:00:00Z" } });
const hash = (material: unknown[]) =>
  createHash("sha256").update(JSON.stringify(["bedrock", material])).digest("hex");
const gpt = { id: "gpt-4o", name: "gpt-4o", provider: "openai", modality: "text" };
const store = () => import("@/lib/models/model-availability-store");
const catalog = () => import("@/lib/models/catalog");
const sweep = async (body: unknown) => {
  const { POST } = await import("@/app/api/models/verify-setup/route");
  const res = await POST(new NextRequest("http://localhost/api/models/verify-setup", {
    method: "POST", body: JSON.stringify(body),
  }));
  return { status: res.status, body: await res.json() };
};

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.useRealTimers();
  Object.assign(state, { row: {}, caller: null, stored: {}, canUseBedrock: true, key: "key-one" });
  vi.stubEnv("AWS_REGION", "us-east-1");
  vi.stubEnv("AWS_PROFILE", "");
  listOpenAIModels.mockResolvedValue([gpt]);
});

describe("Bedrock credential scope", () => {
  it("is the same with no caller and across roles", async () => {
    const { modelCredentialScopes } = await store();
    const without = (await modelCredentialScopes("bedrock"))!.current;
    state.caller = { accountId: "1", roleName: "amplify" };
    const amplify = (await modelCredentialScopes("bedrock"))!.current;
    state.caller = { accountId: "1", roleName: "lambda" };
    expect(amplify).toBe(without);
    expect((await modelCredentialScopes("bedrock"))!.current).toBe(without);
  });

  it("still accepts approvals saved with the account and role", async () => {
    state.caller = { accountId: "1", roleName: "amplify" };
    const { modelCredentialScopes } = await store();
    const { accepted } = (await modelCredentialScopes("bedrock"))!;
    expect(accepted).toContain(hash([null, "us-east-1", "1", "amplify"]));
    expect(accepted).toContain(hash([null, "us-east-1", undefined, undefined]));
  });
});

describe("hosted availability writes", () => {
  it("keeps both of two checks made on different servers at once", async () => {
    const first = await store();
    vi.resetModules(); // a second server has its own write queue
    const second = await store();
    await Promise.all([
      first.patchModelAvailability({ id: "a", provider: "openai" }, pass("s"), "u"),
      second.patchModelAvailability({ id: "b", provider: "openai" }, pass("s"), "u"),
    ]);
    expect(Object.keys(state.stored.modelAvailability as object).sort()).toEqual(["openai:a", "openai:b"]);
  });
});

describe("saved keys that cannot be read", () => {
  it("does not unapprove, save or sweep", async () => {
    const { modelCredentialScopes } = await store();
    const scope = (await modelCredentialScopes("openai"))!.current;
    state.stored = { modelAvailability: { "openai:gpt-4o": pass(scope) } };
    const { getModelCatalog } = await catalog();
    await getModelCatalog();

    state.row = { keysUnavailable: true };
    state.key = null;
    expect(await modelCredentialScopes("openai")).toBeNull();
    const result = await getModelCatalog();
    expect(result.openai[0]).toMatchObject({ id: "gpt-4o", verification: "verified" });
    for (const provider of ["groq", "openai", "anthropic", "google", "xai"] as const) {
      expect(result.providerErrors?.[provider]).toBe(
        "Saved keys could not be read just now. They have not been deleted.",
      );
    }
    const swept = await sweep({ provider: "openai" });
    expect(swept.body).toMatchObject({ done: true, stopped: true, code: "keys_unavailable" });
  });
});

describe("catalog after a failed listing", () => {
  it("keeps the last list, names the provider, and retries within seconds", async () => {
    const { getModelCatalogCached, invalidateModelCatalogCache } = await catalog();
    await getModelCatalogCached();
    invalidateModelCatalogCache();
    listOpenAIModels.mockRejectedValue(new Error("OpenAI models list failed (503)"));
    vi.useFakeTimers({ toFake: ["Date"] });
    const failed = await getModelCatalogCached();
    expect(failed.openai.map(m => m.id)).toEqual(["gpt-4o"]);
    expect(failed.providerErrors?.openai).toBe("OpenAI could not list its models just now.");
    vi.setSystemTime(Date.now() + 6_000);
    await getModelCatalogCached();
    expect(listOpenAIModels).toHaveBeenCalledTimes(3);
  });

  it("does not keep the list when the key has changed", async () => {
    const { getModelCatalog } = await catalog();
    await getModelCatalog();
    state.key = "key-two";
    listOpenAIModels.mockRejectedValue(new Error("OpenAI models list failed (503)"));
    expect((await getModelCatalog()).openai).toEqual([]);
  });

  it("reports the built-in Bedrock list as an error", async () => {
    const result = await (await catalog()).getModelCatalog();
    expect(result.bedrock.length).toBeGreaterThan(0);
    expect(result.providerErrors?.bedrock).toBeTruthy();
  });
});

describe("Bedrock bulk check", () => {
  it("is refused when real AWS calls are off", async () => {
    state.canUseBedrock = false;
    expect((await sweep({ provider: "bedrock" })).status).toBe(403);
    expect(streamBedrockChat).not.toHaveBeenCalled();
  });

  it("counts without calling a model", async () => {
    const { body } = await sweep({ provider: "bedrock", countOnly: true });
    expect(body).toMatchObject({ done: false, remaining: 3 });
    expect(streamBedrockChat).not.toHaveBeenCalled();
  });

  it("moves past temporary failures and ends without saving them as checks", async () => {
    streamBedrockChat.mockImplementation(() => { throw new Error("Request timed out"); });
    const seen: string[] = [];
    for (let i = 0; i < 3; i++) seen.push((await sweep({ provider: "bedrock" })).body.modelId);
    expect(new Set(seen).size).toBe(3);
    expect((await sweep({ provider: "bedrock" })).body).toMatchObject({ done: true, code: "not_checked" });
    for (const record of Object.values(state.stored.modelAvailability as Record<string, object>)) {
      expect(record).not.toHaveProperty("verification");
    }
  });

  it("does not check a model that already passes", async () => {
    const { modelCredentialScopes } = await store();
    const scope = (await modelCredentialScopes("bedrock"))!.current;
    state.stored = { modelAvailability: { "bedrock:amazon.nova-lite-v1:0": pass(scope) } };
    const { body } = await sweep({ provider: "bedrock", countOnly: true, recheckSince: Date.now() });
    expect(body.remaining).toBe(2);
  });
});
