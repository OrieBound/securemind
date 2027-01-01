/**
 * A failed read must never look like "no saved keys", and two saves must not undo each other.
 * All keys here are made up. Parameter Store and DynamoDB are in-memory fakes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { ATTR } from "@/lib/storage/dynamodb-schema";

const fake = vi.hoisted(() => ({
  param: "" as string,
  paramError: null as string | null,
  paramWrites: [] as string[],
  rowError: false,
  rows: new Map<string, unknown>(),
  localRow: null as Record<string, unknown> | null,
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
        fake.paramWrites.push(command.input.Value);
        return {};
      }
      if (fake.paramError) throw Object.assign(new Error("fake failure"), { name: fake.paramError });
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
      return {
        ...driver,
        async get(pk: string, sk: string) {
          if (fake.rowError) throw new Error("fake table failure");
          return driver.get(pk, sk);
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
vi.mock("@/lib/db", () => ({
  db: {
    instanceConfig: {
      findUnique: async () => (fake.localRow ? { ...fake.localRow } : null),
      upsert: async () => ({ ...fake.localRow }),
      update: async ({ data }: { data: Record<string, unknown> }) => {
        fake.localRow = { ...fake.localRow, ...data };
        return fake.localRow;
      },
    },
  },
}));
vi.mock("@/lib/audit-log", () => ({ recordAudit: async () => {} }));
vi.mock("@/lib/identity", async () => {
  const actual = await vi.importActual<typeof import("@/lib/identity")>("@/lib/identity");
  return { ...actual, getIdentity: async () => ({ userId: "admin-1", role: "admin", email: "a@example.test" }) };
});

import {
  ensureInstanceConfig,
  getInstanceConfig,
  getPublicProviderStatus,
  getVendorConsentFlags,
  instanceCanUseBedrock,
  patchInstanceConfig,
} from "@/lib/instance-config";
import { modelCredentialScopes } from "@/lib/models/model-availability-store";
import { createHostedInstanceConfigStore, hostedInstanceConfig } from "@/lib/instance-config-hosted";
import { createMemoryDriver } from "@/lib/workspaces/hosted-dynamo";
import { readVendorKeyBundle, resetVendorKeyStoreForTests } from "@/lib/vendor-key-store";
import { PUT as putProviders } from "@/app/api/settings/providers/route";

const STORED = JSON.stringify({
  groqApiKey: "gsk_fake_groq",
  extra: [{ id: "k1", kind: "openai", label: "OpenAI", secret: "sk-fake-one", createdAt: "2026-01-01T00:00:00Z" }],
});
const MESSAGE =
  "Your saved keys could not be read just now, so nothing was changed. Try again in a moment.";
const addKey = { secret: "sk-ant-fake-two", kind: "anthropic" as const };

const saved = { ...process.env };

beforeEach(async () => {
  process.env.SECUREMIND_EDITION = "cloud";
  process.env.VENDOR_KEYS_PARAM = "/securemind/test/vendor-keys";
  fake.param = STORED;
  fake.paramError = null;
  fake.paramWrites = [];
  fake.rowError = false;
  resetVendorKeyStoreForTests();
  await hostedInstanceConfig().merge({ externalRiskAckAt: new Date(), primaryProvider: "auto" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  process.env = { ...saved };
});

describe("unreadable vendor keys", () => {
  it("adding a key writes nothing and answers 503", async () => {
    fake.paramError = "ThrottlingException";
    await expect(patchInstanceConfig({ addKey }, "admin-1")).rejects.toMatchObject({
      status: 503,
      message: MESSAGE,
    });
    expect(fake.paramWrites).toEqual([]);
    expect(fake.param).toBe(STORED);
  });

  it("removing a key writes nothing and answers 503", async () => {
    fake.paramError = "AccessDeniedException";
    await expect(patchInstanceConfig({ removeKeyId: "extra:k1" }, "admin-1")).rejects.toMatchObject({
      status: 503,
    });
    expect(fake.paramWrites).toEqual([]);
  });

  it("a value that is neither JSON nor a plain Groq key is a failed read", async () => {
    fake.param = STORED.slice(0, 40);
    await expect(patchInstanceConfig({ addKey }, "admin-1")).rejects.toMatchObject({ status: 503 });
    expect(fake.paramWrites).toEqual([]);
  });

  it("still reads a legacy plain Groq key", async () => {
    fake.param = "gsk_fake_legacy";
    expect((await readVendorKeyBundle()).groqApiKey).toBe("gsk_fake_legacy");
  });

  it("normal readers get the row, flagged, with no keys", async () => {
    fake.paramError = "ThrottlingException";
    const row = await getInstanceConfig();
    expect(row?.keysUnavailable).toBe(true);
    expect(row?.groqApiKey).toBeNull();
    expect((await getPublicProviderStatus()).keysUnavailable).toBe(true);
    expect((await hostedInstanceConfig().get())?.keysUnavailable).toBeUndefined();
  });

  it("settings that do not touch keys still save", async () => {
    fake.paramError = "ThrottlingException";
    const status = await patchInstanceConfig({ primaryProvider: "groq" }, "admin-1");
    expect(status.primaryProvider).toBe("groq");
    expect(fake.paramWrites).toEqual([]);
  });

  it("an unreadable settings row refuses every change", async () => {
    fake.rowError = true;
    await expect(patchInstanceConfig({ primaryProvider: "groq" }, "admin-1")).rejects.toMatchObject({
      status: 503,
    });
    expect((await getPublicProviderStatus()).keysUnavailable).toBe(true);
    fake.rowError = false;
    expect((await hostedInstanceConfig().get())?.primaryProvider).toBe("auto");
  });

  it("the providers route passes the 503 and its message on", async () => {
    fake.paramError = "ThrottlingException";
    const res = await putProviders(
      new NextRequest("http://localhost/api/settings/providers", {
        method: "PUT",
        body: JSON.stringify({ addKey }),
        headers: { "Content-Type": "application/json" },
      }),
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: MESSAGE });
  });

  it("ParameterNotFound still allows a first save", async () => {
    fake.paramError = "ParameterNotFound";
    await patchInstanceConfig({ addKey }, "admin-1");
    expect(fake.paramWrites).toHaveLength(1);
    expect(JSON.parse(fake.param).extra).toHaveLength(1);
  });

  it("adds to the stored keys after a good read", async () => {
    await patchInstanceConfig({ addKey }, "admin-1");
    expect(JSON.parse(fake.param).extra).toHaveLength(2);
    expect(JSON.parse(fake.param).groqApiKey).toBe("gsk_fake_groq");
  });
});

describe("hosted settings row", () => {
  const item = (content: string) => ({
    [ATTR.userId]: { S: "instance" },
    [ATTR.category]: { S: "instance_config" },
    [ATTR.content]: { S: content },
  });

  it("keeps both of two overlapping saves", async () => {
    const store = createHostedInstanceConfigStore(createMemoryDriver());
    await store.ensure();
    await Promise.all([store.merge({ portalName: "Northwind" }), store.merge({ allowRealAws: true })]);
    const row = await store.get();
    expect(row?.portalName).toBe("Northwind");
    expect(row?.allowRealAws).toBe(true);
  });

  it("reruns a function save against the newest row", async () => {
    const store = createHostedInstanceConfigStore(createMemoryDriver());
    const add = (name: string) =>
      store.merge(current => ({
        modelAvailability: { ...(current.modelAvailability as object | null), [name]: true },
      }));
    await Promise.all([add("a"), add("b"), add("c")]);
    expect((await store.get())?.modelAvailability).toEqual({ a: true, b: true, c: true });
  });

  it("does not replace a corrupt row", async () => {
    const driver = createMemoryDriver();
    const store = createHostedInstanceConfigStore(driver);
    await driver.put("app#instance", "cfg#singleton", item("{not json"));
    await expect(store.get()).rejects.toThrow();
    await expect(store.merge({ allowRealAws: true })).rejects.toThrow();
    await expect(store.ensure()).rejects.toThrow();
    expect((await driver.get("app#instance", "cfg#singleton"))?.[ATTR.content]?.S).toBe("{not json");
  });

  it("writes over an older row that has no version", async () => {
    const driver = createMemoryDriver();
    const store = createHostedInstanceConfigStore(driver);
    await driver.put("app#instance", "cfg#singleton", item(JSON.stringify({ id: "singleton", ownerUserId: "o1" })));
    await store.merge({ allowRealAws: true });
    const row = await store.get();
    expect(row?.ownerUserId).toBe("o1");
    expect(row?.allowRealAws).toBe(true);
  });

  it("keeps legacy keys in the row through an unrelated save", async () => {
    const driver = createMemoryDriver();
    const store = createHostedInstanceConfigStore(driver);
    await driver.put("app#instance", "cfg#singleton", item(JSON.stringify({ groqApiKey: "gsk_fake_left" })));
    await store.merge({ allowRealAws: true });
    expect((await store.get())?.groqApiKey).toBe("gsk_fake_left");
    await store.merge({ groqApiKey: null });
    expect((await store.get())?.groqApiKey).toBeNull();
  });
});

describe("local key list", () => {
  const broken = { id: "bad", kind: "openai", label: "Old", secret: "smenc:v1:aaaa.bbbb.cccc", createdAt: "x" };

  beforeEach(() => {
    delete process.env.SECUREMIND_EDITION;
    process.env.INSTANCE_ENCRYPTION_KEY = "test-passphrase-not-a-real-key";
    fake.localRow = {
      id: "singleton",
      primaryProvider: "auto",
      externalRiskAckAt: new Date(),
      extraProviderKeys: [broken],
      updatedAt: new Date(),
    };
  });

  const stored = () => fake.localRow!.extraProviderKeys as Array<{ id: string; secret: string }>;

  it("keeps an entry it cannot decrypt when a key is added", async () => {
    await patchInstanceConfig({ addKey }, "admin-1");
    expect(stored()).toHaveLength(2);
    expect(stored()[0]).toMatchObject({ id: "bad", secret: broken.secret });
    expect(stored()[1].secret.startsWith("smenc:v1:")).toBe(true);
  });

  it("keeps it when another key is removed, and removes it when asked", async () => {
    await patchInstanceConfig({ addKey }, "admin-1");
    await patchInstanceConfig({ removeKeyId: `extra:${stored()[1].id}` }, "admin-1");
    expect(stored().map(k => k.id)).toEqual(["bad"]);
    await patchInstanceConfig({ removeKeyId: "extra:bad" }, "admin-1");
    expect(stored()).toEqual([]);
  });
});

describe("unreadable settings row", () => {
  it("is flagged, with every gate still closed", async () => {
    await hostedInstanceConfig().merge({ allowRealAws: true });
    fake.rowError = true;
    const row = await getInstanceConfig();
    expect(row).toMatchObject({ settingsUnavailable: true, keysUnavailable: true, allowRealAws: false });
    expect(row?.externalRiskAckAt).toBeNull();
    expect(await getVendorConsentFlags()).toMatchObject({
      keysUnavailable: true,
      allowRealAws: false,
      externalRiskAckAt: null,
      hasGroqKey: false,
    });
    expect(await instanceCanUseBedrock()).toBe(false);
    await expect(ensureInstanceConfig()).rejects.toThrow();
  });

  it("leaves every provider's approval scope unknown", async () => {
    fake.rowError = true;
    for (const provider of ["bedrock", "openai", "groq"] as const) {
      expect(await modelCredentialScopes(provider)).toBeNull();
    }
  });

  it("unreadable keys alone do not hide the Bedrock scope", async () => {
    fake.paramError = "ThrottlingException";
    expect(await modelCredentialScopes("bedrock")).not.toBeNull();
    expect(await modelCredentialScopes("openai")).toBeNull();
  });
});

describe("saving keys at the same moment", () => {
  const add = (secret: string) => patchInstanceConfig({ addKey: { secret, kind: "openai" } }, "admin-1");
  const secrets = () => (JSON.parse(fake.param).extra as Array<{ secret: string }>).map(k => k.secret);

  it("keeps both keys", async () => {
    await Promise.all([add("sk-fake-two"), add("sk-fake-three")]);
    expect(secrets().sort()).toEqual(["sk-fake-one", "sk-fake-three", "sk-fake-two"]);
  });

  it("releases the lock when the save is refused", async () => {
    fake.paramError = "ThrottlingException";
    await expect(add("sk-fake-two")).rejects.toMatchObject({ status: 503 });
    fake.paramError = null;
    await add("sk-fake-two");
    expect(secrets()).toHaveLength(2);
  });

  it("gives up with 503 while another save holds the lock, then works once it expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      await hostedInstanceConfig().lockKeys(); // never released, like a crashed server
      const refused = expect(add("sk-fake-two")).rejects.toMatchObject({ status: 503, message: MESSAGE });
      await vi.advanceTimersByTimeAsync(8_000);
      await refused;
      expect(fake.paramWrites).toEqual([]);
      await vi.advanceTimersByTimeAsync(30_000);
      await add("sk-fake-two");
      expect(secrets()).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a late release does not free someone else's lock", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "Date"] });
    try {
      const store = createHostedInstanceConfigStore(createMemoryDriver());
      const first = await store.lockKeys();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(first.stillHeld()).toBe(false);
      const second = await store.lockKeys();
      await first.release();
      const third = expect(store.lockKeys()).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(8_000);
      await third;
      await second.release();
      await (await store.lockKeys()).release();
    } finally {
      vi.useRealTimers();
    }
  });
});
