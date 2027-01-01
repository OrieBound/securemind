/**
 * Saved keys and model approvals, end to end on the hosted path: two separately loaded copies of
 * the modules (two servers) share one fake DynamoDB table and one fake Parameter Store. The real
 * DynamoDB driver, settings store, key store, catalog and reachability check all run; only the AWS
 * SDK clients and vendor HTTP calls are fake. All keys are made up.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const cloud = vi.hoisted(() => ({
  rows: new Map<string, Record<string, { S?: string }>>(),
  /** Number of good settings-row reads before the next one fails once. null: never fail. */
  failRowReadAfter: null as number | null,
  ddbDown: false,
  param: null as string | null,
  ssmReadError: null as string | null,
  ssmWriteError: null as string | null,
  paramWrites: 0,
  roleName: "amplify" as string | null,
  converse: (async () => "OK") as (modelId: string) => Promise<string>,
}));

vi.mock("@aws-sdk/client-dynamodb", async importOriginal => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-dynamodb")>();
  type Input = {
    Key?: Record<string, { S: string }>;
    Item?: Record<string, { S?: string }>;
    ConditionExpression?: string;
    ExpressionAttributeValues?: Record<string, { S: string }>;
  };
  const id = (r: Record<string, { S?: string }>) => `${r.workspaceId!.S}|${r.fragmentId!.S}`;
  class DynamoDBClient {
    async send(command: { input: Input }) {
      // A real network hop, so the two servers interleave.
      await new Promise(resolve => setTimeout(resolve, 1));
      if (cloud.ddbDown) throw Object.assign(new Error("fake outage"), { name: "InternalServerError" });
      const input = command.input;
      if (command instanceof actual.GetItemCommand) {
        const key = id(input.Key!);
        if (key.endsWith("cfg#singleton") && cloud.failRowReadAfter !== null && cloud.failRowReadAfter-- === 0) {
          throw Object.assign(new Error("fake read failure"), { name: "ThrottlingException" });
        }
        return { Item: structuredClone(cloud.rows.get(key)) };
      }
      const key = id(input.Item!);
      const current = cloud.rows.get(key);
      const condition = input.ConditionExpression;
      const failed = condition?.startsWith("attribute_not_exists")
        ? current !== undefined
        : condition
          ? current?.content?.S !== input.ExpressionAttributeValues![":previous"]!.S
          : false;
      if (failed) throw Object.assign(new Error("condition"), { name: "ConditionalCheckFailedException" });
      cloud.rows.set(key, structuredClone(input.Item!));
      return {};
    }
  }
  return { ...actual, DynamoDBClient };
});

vi.mock("@aws-sdk/client-ssm", () => {
  class GetParameterCommand {
    constructor(public input: unknown) {}
  }
  class PutParameterCommand {
    constructor(public input: { Value: string }) {}
  }
  const error = (name: string) => Object.assign(new Error("fake ssm failure"), { name });
  class SSMClient {
    async send(command: unknown) {
      await new Promise(resolve => setTimeout(resolve, 1));
      if (command instanceof PutParameterCommand) {
        if (cloud.ssmWriteError) throw error(cloud.ssmWriteError);
        cloud.param = command.input.Value;
        cloud.paramWrites++;
        return {};
      }
      if (cloud.ssmReadError) throw error(cloud.ssmReadError);
      if (cloud.param === null) throw error("ParameterNotFound");
      return { Parameter: { Value: cloud.param } };
    }
  }
  return { GetParameterCommand, PutParameterCommand, SSMClient };
});

vi.mock("@aws-sdk/client-sts", () => ({
  GetCallerIdentityCommand: class {},
  STSClient: class {
    async send() {
      if (!cloud.roleName) throw new Error("fake STS failure");
      return { Account: "111111111111", Arn: `arn:aws:sts::111111111111:assumed-role/${cloud.roleName}/s` };
    }
  },
}));
vi.mock("@aws-sdk/credential-providers", () => ({
  fromNodeProviderChain: () => async () => ({ accessKeyId: "AKIAMADEUPKEY000000", secretAccessKey: "made-up" }),
}));
// Listing is denied, so the catalog uses its built-in Bedrock list.
vi.mock("@aws-sdk/client-bedrock", () => ({
  BedrockClient: class {
    async send() {
      throw Object.assign(new Error("fake listing failure"), { name: "InternalServerException" });
    }
  },
  ListFoundationModelsCommand: class {},
  ListInferenceProfilesCommand: class {},
  GetFoundationModelAvailabilityCommand: class {},
}));
vi.mock("@aws-sdk/client-bedrock-runtime", () => ({
  ConverseStreamCommand: class {
    constructor(public input: { modelId: string }) {}
  },
  BedrockRuntimeClient: class {
    async send(command: { input: { modelId: string } }) {
      const text = await cloud.converse(command.input.modelId);
      return {
        stream: (async function* () {
          yield { contentBlockDelta: { delta: { text } } };
        })(),
      };
    }
  },
}));
vi.mock("@/lib/db", () => ({ db: {} }));

const NOVA = "amazon.nova-lite-v1:0";
const KEYS_503 = { status: 503 };
const openaiKey = (secret: string) => ({
  acknowledgeExternalRisk: true,
  addKey: { secret, kind: "openai" as const },
});
const storedSecrets = () =>
  (JSON.parse(cloud.param ?? '{"extra":[]}').extra as Array<{ secret: string }>).map(k => k.secret).sort();
const rowContent = () =>
  JSON.parse(cloud.rows.get("app#instance|cfg#singleton")!.content!.S!) as Record<string, unknown>;

/** One server: its own module instances (queues, caches, singletons). */
async function server() {
  vi.resetModules();
  return {
    config: await import("@/lib/instance-config"),
    hosted: await import("@/lib/instance-config-hosted"),
    store: await import("@/lib/models/model-availability-store"),
    reach: await import("@/lib/models/reachability"),
    catalog: await import("@/lib/models/catalog"),
    allow: await import("@/lib/models/allowlist"),
    retire: await import("@/lib/models/retire-failed-model"),
    policy: await import("@/lib/security-policy"),
    pricing: await import("@/lib/pricing/rate-overrides-store"),
  };
}
type Server = Awaited<ReturnType<typeof server>>;

const novaLite = async (s: Server) => (await s.catalog.getModelCatalog()).bedrock.find(m => m.id === NOVA)!;
const enable = (s: Server, modelId = NOVA, provider = "bedrock") =>
  s.reach.checkModelReachability({ modelId, providerHint: provider, userId: "admin-1" });
const setUp = (s: Server) =>
  s.config.patchInstanceConfig({ acknowledgeExternalRisk: true, allowRealAws: true }, "admin-1");

const savedEnv = { ...process.env };

beforeEach(() => {
  Object.assign(process.env, {
    SECUREMIND_EDITION: "cloud",
    AWS_REGION: "us-east-1",
    VENDOR_KEYS_PARAM: "/securemind/test/vendor-keys",
    DYNAMODB_FRAGMENTS_TABLE: "fake-table",
    AWS_SHARED_CREDENTIALS_FILE: "/nonexistent/credentials",
    AWS_CONFIG_FILE: "/nonexistent/config",
  });
  for (const name of ["AWS_ENDPOINT_URL", "AWS_PROFILE", "ALLOW_REAL_AWS", "GROQ_API_KEY", "OLLAMA_BASE_URL"]) {
    delete process.env[name];
  }
  cloud.rows.clear();
  Object.assign(cloud, {
    failRowReadAfter: null,
    ddbDown: false,
    param: null,
    ssmReadError: null,
    ssmWriteError: null,
    paramWrites: 0,
    roleName: "amplify",
    converse: async () => "OK",
  });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  // Vendor model lists.
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: [{ id: "gpt-4o" }] })));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  process.env = { ...savedEnv };
});

describe("first install and partial outages", () => {
  it("an empty install saves the first key, and a second server sees it", async () => {
    const a = await server();
    const b = await server();
    await a.config.patchInstanceConfig(openaiKey("sk-made-up-one"), "admin-1");
    expect(storedSecrets()).toEqual(["sk-made-up-one"]);
    expect((await b.config.getPublicProviderStatus()).keys.length).toBeGreaterThan(0);
    expect(rowContent().extraProviderKeys ?? null).toBeNull();
  });

  it("without consent a key is refused, nothing is written and the lock is freed", async () => {
    const a = await server();
    await expect(
      a.config.patchInstanceConfig({ addKey: { secret: "sk-made-up-one", kind: "openai" } }, "admin-1"),
    ).rejects.toThrow(/Acknowledge vendor API risk/);
    expect(cloud.paramWrites).toBe(0);
    await (await server()).config.patchInstanceConfig(openaiKey("sk-made-up-one"), "admin-1");
    expect(storedSecrets()).toEqual(["sk-made-up-one"]);
  });

  it("add, remove and clear refuse after one failed read, then work", async () => {
    const a = await server();
    await a.config.patchInstanceConfig(openaiKey("sk-made-up-one"), "admin-1");
    await a.config.patchInstanceConfig({ groqApiKey: "gsk_made_up_groq" }, "admin-1");
    const before = cloud.param;
    const id = JSON.parse(before!).extra[0].id as string;
    for (const patch of [openaiKey("sk-made-up-two"), { removeKeyId: `extra:${id}` }, { clearGroqApiKey: true }]) {
      cloud.ssmReadError = "ThrottlingException";
      const fresh = await server(); // cold: no cached copy of the keys
      await expect(fresh.config.patchInstanceConfig(patch, "admin-1")).rejects.toMatchObject(KEYS_503);
      expect(cloud.param).toBe(before);
      cloud.ssmReadError = null;
    }
    await a.config.patchInstanceConfig(openaiKey("sk-made-up-two"), "admin-1");
    expect(storedSecrets()).toEqual(["sk-made-up-one", "sk-made-up-two"]);
    expect(JSON.parse(cloud.param!).groqApiKey).toBe("gsk_made_up_groq");
  });

  it("DynamoDB down, Parameter Store up: nothing is written to either", async () => {
    const a = await server();
    await a.config.patchInstanceConfig(openaiKey("sk-made-up-one"), "admin-1");
    const row = cloud.rows.get("app#instance|cfg#singleton")!.content!.S;
    const writes = cloud.paramWrites;
    cloud.ddbDown = true;
    await expect(a.config.patchInstanceConfig(openaiKey("sk-made-up-two"), "admin-1")).rejects.toMatchObject(KEYS_503);
    await expect(a.config.patchInstanceConfig({ allowRealAws: true }, "admin-1")).rejects.toMatchObject(KEYS_503);
    cloud.ddbDown = false;
    expect(cloud.paramWrites).toBe(writes);
    expect(cloud.rows.get("app#instance|cfg#singleton")!.content!.S).toBe(row);
  });

  it("a refused Parameter Store write keeps the old keys and frees the lock", async () => {
    const a = await server();
    await a.config.patchInstanceConfig(openaiKey("sk-made-up-one"), "admin-1");
    cloud.ssmWriteError = "AccessDeniedException";
    await expect(a.config.patchInstanceConfig(openaiKey("sk-made-up-two"), "admin-1")).rejects.toThrow();
    cloud.ssmWriteError = null;
    const b = await server();
    await b.config.patchInstanceConfig(openaiKey("sk-made-up-two"), "admin-1");
    expect(storedSecrets()).toEqual(["sk-made-up-one", "sk-made-up-two"]);
  });

  it("legacy keys in the old row move to Parameter Store without loss, with two servers saving", async () => {
    cloud.rows.set("app#instance|cfg#singleton", {
      workspaceId: { S: "app#instance" },
      fragmentId: { S: "cfg#singleton" },
      content: {
        S: JSON.stringify({
          id: "singleton",
          ownerUserId: "owner-1",
          externalRiskAckAt: "2026-01-01T00:00:00Z",
          extraProviderKeys: [{ id: "old", kind: "openai", label: "Old", secret: "sk-made-up-legacy", createdAt: "x" }],
        }),
      },
    });
    const a = await server();
    const b = await server();
    await Promise.all([
      a.config.patchInstanceConfig(openaiKey("sk-made-up-new"), "admin-1"),
      b.config.getInstanceConfig(),
    ]);
    expect(storedSecrets()).toEqual(["sk-made-up-legacy", "sk-made-up-new"]);
    expect(rowContent().ownerUserId).toBe("owner-1");
  });
});

describe("two servers at once", () => {
  it("settings, keys and model checks all survive", async () => {
    const a = await server();
    await setUp(a);
    const b = await server();
    await Promise.all([
      a.config.patchInstanceConfig(openaiKey("sk-made-up-one"), "admin-1"),
      b.config.patchInstanceConfig(openaiKey("sk-made-up-two"), "admin-1"),
      a.config.patchInstanceConfig({ bedrockChatModel: NOVA }, "admin-1"),
      enable(b),
      b.store.patchModelAvailability({ id: "gpt-4o", provider: "openai" }, { hidden: true }, "admin-1"),
    ]);
    expect(storedSecrets()).toEqual(["sk-made-up-one", "sk-made-up-two"]);
    expect(rowContent().bedrockChatModel).toBe(NOVA);
    expect(Object.keys(rowContent().modelAvailability as object).sort()).toEqual([
      `bedrock:${NOVA}`,
      "openai:gpt-4o",
    ]);
  });

  it("a key removed during a check does not get that check's approval under the new key", async () => {
    const a = await server();
    const b = await server();
    await a.config.patchInstanceConfig(
      openaiKey("sk-made-up-one"),
      "admin-1",
    );
    let answer!: () => void;
    let asked!: () => void;
    const requested = new Promise<void>(resolve => { asked = resolve; });
    vi.stubGlobal("fetch", vi.fn(async (url: string) => {
      if (!url.includes("chat/completions")) return Response.json({ data: [{ id: "gpt-4o" }] });
      asked();
      await new Promise<void>(resolve => { answer = resolve; });
      return new Response('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n');
    }));

    const running = enable(a, "gpt-4o", "openai");
    await requested;
    const id = JSON.parse(cloud.param!).extra[0].id as string;
    await b.config.patchInstanceConfig({ removeKeyId: `extra:${id}` }, "admin-1");
    await b.config.patchInstanceConfig(openaiKey("sk-made-up-two"), "admin-1");
    answer();
    expect((await running).ok).toBe(true);

    const c = await server();
    const model = (await c.catalog.getModelCatalog()).openai[0]!;
    expect(model.verification).toBe("unverified");
  });
});

describe("how long checks last", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T00:00:00Z"));
  });

  it("a pass outlives 400 days; a failure ages out after 7", async () => {
    const a = await server();
    await setUp(a);
    await enable(a);
    cloud.converse = async () => {
      throw Object.assign(new Error("This model version has reached the end of its life."), {
        name: "ResourceNotFoundException",
      });
    };
    await enable(a, "amazon.nova-micro-v1:0");

    const micro = async () =>
      (await (await server()).catalog.getModelCatalog()).bedrock.find(m => m.id === "amazon.nova-micro-v1:0")!;
    vi.setSystemTime(new Date("2027-01-07T23:00:00Z"));
    expect((await micro()).verification).toBe("failed");
    vi.setSystemTime(new Date("2027-01-08T01:00:00Z"));
    expect((await micro()).verification).toBe("unverified");
    vi.setSystemTime(new Date("2028-02-05T00:00:00Z"));
    expect((await novaLite(await server())).verification).toBe("verified");
  });

  it.each([
    ["ThrottlingException", "Too many requests, please wait before trying again."],
    ["ModelTimeoutException", "Model has timed out in processing the request."],
    ["InternalServerException", "The system encountered an unexpected error."],
    ["ServiceUnavailableException", "Bedrock is unable to process your request."],
    ["AccessDeniedException", "User is not authorized to perform: bedrock:InvokeModel"],
  ])("a %s on a re-test or in chat keeps an approval", async (name, message) => {
    const a = await server();
    await setUp(a);
    await enable(a);
    cloud.converse = async () => { throw Object.assign(new Error(message), { name }); };
    expect((await enable(a)).ok).toBe(false);
    const note = await a.retire.retireModelAfterChatFailure({
      err: Object.assign(new Error(message), { name }), provider: "bedrock", model: NOVA, userId: "member-1",
    });
    expect(note).toBeNull();
    expect((await novaLite(await server())).verification).toBe("verified");
  });
});

describe("Bedrock approvals across roles and versions", () => {
  it("a new approval holds on another role and when STS fails", async () => {
    const a = await server();
    await setUp(a);
    await enable(a);
    cloud.roleName = "chat-lambda";
    expect((await novaLite(await server())).verification).toBe("verified");
    cloud.roleName = null;
    expect((await novaLite(await server())).verification).toBe("verified");
  });

  /** A row as the old version wrote it: scope hashed with account and role, no new fields. */
  async function oldRow() {
    const { createHash } = await import("node:crypto");
    const scope = createHash("sha256")
      .update(JSON.stringify(["bedrock", [null, "us-east-1", "111111111111", "amplify"]]))
      .digest("hex");
    const a = await server();
    await setUp(a);
    await a.store.patchModelAvailability(
      { id: NOVA, provider: "bedrock" },
      { verification: { ok: true, scope, checkedAt: "2026-11-01T00:00:00Z" } },
      "admin-1",
    );
  }

  it("an old approval counts on the role that made it", async () => {
    await oldRow();
    expect((await novaLite(await server())).verification).toBe("verified");
  });

  // Accepted limit: another role cannot recompute the old scope. Chat does not require a check.
  it("an old approval stays with its role and does not block the model on another", async () => {
    await oldRow();
    expect((await novaLite(await server())).verification).toBe("verified");
    cloud.roleName = "chat-lambda";
    expect(await (await server()).allow.resolveAllowedModel(NOVA)).toEqual({ model: NOVA, provider: "bedrock" });
  });
});

describe("Bedrock chat failures", () => {
  const afterChat = async (name: string, message: string) => {
    const a = await server();
    await setUp(a);
    await enable(a);
    await a.retire.retireModelAfterChatFailure({
      err: Object.assign(new Error(message), { name }), provider: "bedrock", model: NOVA, userId: "member-1",
    });
    return (await novaLite(await server())).verification;
  };

  it("unlists a model AWS reports as end of life", async () => {
    expect(await afterChat("ResourceNotFoundException", "This model version has reached the end of its life."))
      .toBe("failed");
  });

  it("keeps a model when the AWS sign-in session is missing or expired", async () => {
    // Exact wording from @aws-sdk/token-providers.
    const message =
      "The SSO session token associated with profile=dev was not found or is invalid. " +
      "To refresh this SSO session run 'aws sso login' with the corresponding profile.";
    expect(await afterChat("TokenProviderError", message)).toBe("verified");
  });
});

describe("other writers after a read that fails once", () => {
  it("the security policy is not reported as the default when one read fails", async () => {
    const a = await server();
    await a.policy.applySecurityPolicy({ actorUserId: "admin-1", piiSensitivity: "high", safeTerms: [] });
    cloud.failRowReadAfter = 1; // the existence check succeeds, the read of the policy fails
    const seen = await a.policy.getSecurityPolicy().then(p => p.piiSensitivity, () => "refused");
    expect(seen).not.toBe("balanced");
  });

  it("saved price overrides are not reported as none when one read fails", async () => {
    const a = await server();
    await a.pricing.savePricingRateOverrides({ "bedrock:x": { inputPerM: 1, outputPerM: 2 } }, "admin-1");
    cloud.failRowReadAfter = 0;
    // The Admin's price screen saves the whole table it was shown, so "none" here gets saved.
    const seen = await a.pricing.getPricingRateOverrides().then(map => Object.keys(map), () => "refused");
    expect(seen).not.toEqual([]);
  });
});
