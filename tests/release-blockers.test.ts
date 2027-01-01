/**
 * A failed read must not weaken the scrub policy, erase old keys, unlist a model or move ownership.
 * All keys here are made up.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { ATTR } from "@/lib/storage/dynamodb-schema";

const fake = vi.hoisted(() => ({
  param: "",
  rowReads: 0,
  failReadsFrom: Infinity,
  driver: null as null | { put(pk: string, sk: string, item: unknown): Promise<void> },
  writes: 0,
}));

vi.mock("@aws-sdk/client-ssm", () => {
  class GetParameterCommand {
    constructor(public input: unknown) {}
  }
  class PutParameterCommand {
    constructor(public input: { Value: string }) {}
  }
  class SSMClient {
    async send(command: unknown) {
      if (command instanceof PutParameterCommand) {
        fake.param = command.input.Value;
        return {};
      }
      return { Parameter: { Value: fake.param } };
    }
  }
  return { GetParameterCommand, PutParameterCommand, SSMClient };
});

vi.mock("@/lib/workspaces/hosted-dynamo", async () => {
  const actual = await vi.importActual<typeof import("@/lib/workspaces/hosted-dynamo")>(
    "@/lib/workspaces/hosted-dynamo",
  );
  return {
    ...actual,
    createDynamoDriver: () => {
      const driver = actual.createMemoryDriver();
      fake.driver = driver as never;
      return {
        ...driver,
        async get(pk: string, sk: string) {
          if (sk === "cfg#singleton" && ++fake.rowReads >= fake.failReadsFrom) throw new Error("fake table failure");
          return driver.get(pk, sk);
        },
        async putIfUnchanged(...args: Parameters<typeof driver.putIfUnchanged>) {
          if (args[1] === "cfg#singleton") fake.writes++;
          return driver.putIfUnchanged(...args);
        },
      };
    },
  };
});
vi.mock("@/lib/aws-credentials", () => ({
  withRealAwsEndpoints: <T>(fn: () => Promise<T>) => fn(),
  getAwsCredentialStatus: async () => ({ detected: false, region: "us-east-1", allowRealAws: false }),
  canUseBedrock: async () => false,
  resetAwsCredentialCache: () => {},
}));
vi.mock("@/lib/models/catalog", () => ({ invalidateModelCatalogCache: () => {} }));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/audit-log", () => ({ recordAudit: async () => {} }));
vi.mock("@/lib/identity", async () => {
  const actual = await vi.importActual<typeof import("@/lib/identity")>("@/lib/identity");
  return { ...actual, getIdentity: async () => ({ userId: "admin-1", role: "admin", email: "a@example.test" }) };
});

import { getInstanceConfig, patchInstanceConfig } from "@/lib/instance-config";
import { hostedInstanceConfig } from "@/lib/instance-config-hosted";
import { resetVendorKeyStoreForTests } from "@/lib/vendor-key-store";
import { getSecurityPolicy, resolveIngestScrubOptions } from "@/lib/security-policy";
import { GET as getPolicy, PUT as putPolicy } from "@/app/api/settings/security/route";
import { diagnoseModelTestError, isModelUnusableCode } from "@/lib/models/test-diagnose";
import { ensureOwnerBootstrap } from "@/lib/cognito-admin";

const term = { id: "t1", kind: "domain", value: "corp.internal" };
const broken = "smenc:v1:aaaa.bbbb.cccc";

async function seedRow(extra: Record<string, unknown>) {
  await hostedInstanceConfig().get();
  await fake.driver!.put("app#instance", "cfg#singleton", {
    [ATTR.userId]: { S: "instance" },
    [ATTR.category]: { S: "instance_config" },
    [ATTR.content]: {
      S: JSON.stringify({ id: "singleton", piiSensitivity: "high", safeTerms: [term], ownerUserId: "owner-1", ...extra }),
    },
  });
  fake.rowReads = 0;
  fake.writes = 0;
}

beforeEach(async () => {
  process.env.SECUREMIND_EDITION = "cloud";
  process.env.VENDOR_KEYS_PARAM = "/securemind/test/vendor-keys";
  process.env.INSTANCE_ENCRYPTION_KEY = "test-passphrase-not-a-real-key";
  fake.failReadsFrom = Infinity;
  fake.param = "{}";
  resetVendorKeyStoreForTests();
  await seedRow({});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

const put = (body: unknown) =>
  putPolicy(new NextRequest("http://localhost/api/settings/security", { method: "PUT", body: JSON.stringify(body) }));

describe("security policy", () => {
  it.each([1, 2])("never falls back to defaults when read %i and later fail", async from => {
    fake.failReadsFrom = from;
    await expect(getSecurityPolicy()).rejects.toMatchObject({ status: 503 });
    await expect(resolveIngestScrubOptions()).rejects.toMatchObject({ status: 503 });
    expect((await getPolicy(new NextRequest("http://localhost/api/settings/security"))).status).toBe(503);
  });

  it("a save from a failed read writes nothing", async () => {
    fake.failReadsFrom = 1;
    expect((await put({ piiSensitivity: "low" })).status).toBe(503);
    expect(fake.writes).toBe(0);
  });

  it("changes only what was sent", async () => {
    expect((await put({ piiSensitivity: "low" })).status).toBe(200);
    const row = await hostedInstanceConfig().get();
    expect(row?.piiSensitivity).toBe("low");
    expect(row?.safeTerms).toEqual([term]);
  });
});

describe("old keys in the settings row", () => {
  const entry = { id: "old", kind: "openai", label: "Old", secret: broken, createdAt: "x" };

  it("keeps ones it cannot decrypt through a read and a save", async () => {
    await seedRow({ groqApiKey: broken, extraProviderKeys: [entry] });
    await getInstanceConfig();
    expect((await hostedInstanceConfig().get())?.extraProviderKeys).toEqual([entry]);
    await patchInstanceConfig({ addKey: { secret: "sk-fake-new", kind: "openai" }, acknowledgeExternalRisk: true }, "a");
    const row = await hostedInstanceConfig().get();
    expect(row?.groqApiKey).toBe(broken);
    expect(row?.extraProviderKeys).toEqual([entry]);
    expect(fake.param).not.toContain("smenc");
  });

  it("clears them once every one is in Parameter Store", async () => {
    await seedRow({ extraProviderKeys: [{ ...entry, secret: "sk-fake-old" }] });
    await getInstanceConfig();
    expect(fake.param).toContain("sk-fake-old");
    expect((await hostedInstanceConfig().get())?.extraProviderKeys).toBeNull();
  });

  it("does not clear a key Parameter Store does not hold", async () => {
    fake.param = JSON.stringify({ groqApiKey: "gsk_fake_other", extra: [] });
    await seedRow({ extraProviderKeys: [{ ...entry, secret: "sk-fake-only-in-row" }] });
    await getInstanceConfig();
    expect((await hostedInstanceConfig().get())?.extraProviderKeys).toHaveLength(1);
  });
});

describe("credential errors", () => {
  const named = (name: string, message: string) => Object.assign(new Error(message), { name });
  it.each([
    ["bedrock", named("TokenProviderError", "The SSO session token associated with profile=dev was not found or is invalid.")],
    ["bedrock", named("CredentialsProviderError", "Could not load credentials from any providers")],
    ["bedrock", named("ExpiredTokenException", "The security token included in the request is expired")],
    ["google", new Error("Google request failed (400): API Key not found. Please pass a valid API key.")],
    ["openai", new Error("OpenAI request failed (401): Incorrect API key provided")],
  ])("%s sign-in trouble is temporary", (provider, err) => {
    const d = diagnoseModelTestError(err, provider, "some-model");
    expect(d.code).toBe("access_denied");
    expect(isModelUnusableCode(d.code)).toBe(false);
  });

  it("still reports a retired model", () => {
    expect(diagnoseModelTestError(new Error("failed (404): model not found"), "openai", "x").code).toBe("not_available");
  });
});

describe("owner bootstrap", () => {
  const other = [{ sub: "someone-else", username: "u", enabled: true, groups: ["admin"] }];

  it("stops without writing when the owner cannot be read", async () => {
    fake.failReadsFrom = 1;
    await expect(ensureOwnerBootstrap(other as never)).rejects.toMatchObject({ status: 503 });
    expect(fake.writes).toBe(0);
    fake.failReadsFrom = Infinity;
    expect((await hostedInstanceConfig().get())?.ownerUserId).toBe("owner-1");
  });
});
