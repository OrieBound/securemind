/**
 * List text chat models available from configured providers (server-side).
 */

import {
  getInstanceAwsStatus,
  getInstanceConfig,
  instanceCanUseBedrock,
  resolveRuntimeSecrets,
} from "@/lib/instance-config";
import { withRealAwsEndpoints } from "@/lib/aws-credentials";
import { formatGroqConnectivityError } from "./groq-connectivity";
import { selectGroqApiKey } from "./groq";
import { probeOllama, ollamaModelCapabilities } from "./ollama";
import { resolveVendorApiKey } from "./vendor-secrets";
import { listOpenAIModels } from "./openai";
import { listAnthropicModels } from "./anthropic";
import { listGoogleModels } from "./google";
import { listXaiModels } from "./xai";
import { runtimeEdition } from "@/lib/runtime-env";
import { selectInvocableBedrockModels, applyBedrockAvailability, uniqueFoundationModelIds, type BedrockAvailability } from "./bedrock-catalog";
import { isBedrockIdDenied } from "./bedrock-denylist";
import { getModelAvailability, modelCredentialScopes, type ModelScopes } from "./model-availability-store";
import { modelKey, withModelAvailability } from "./model-availability";
import {
  BEDROCK_TEXT_MODELS,
  formatBedrockCatalogError,
  modalityForListedModel,
  type CatalogModel,
  type ModelCatalogBuckets,
} from "./catalog-shared";

export type { CatalogModel } from "./catalog-shared";
export { BEDROCK_TEXT_MODELS } from "./catalog-shared";

/**
 * Live Bedrock text models for the selected profile and region.
 *
 * Filters to what this app can actually stream, using **list APIs only**:
 *  - TEXT output, streaming supported, ACTIVE lifecycle (drops LEGACY versions)
 *  - inference-profile ids when AWS publishes one (`us.*` / `global.*`)
 *
 * Never InvokeModel / Converse here. Bedrock bills tokens on inference, not
 * on ListFoundationModels / ListInferenceProfiles / GetFoundationModelAvailability.
 * A Test invoke remains an opt-in Admin path.
 *
 * Models that are PROVISIONED-only are dropped — invoking one needs a
 * provisioned throughput ARN this app does not manage.
 */
async function listAllInferenceProfiles(
  client: InstanceType<typeof import("@aws-sdk/client-bedrock").BedrockClient>,
  ListInferenceProfilesCommand: typeof import("@aws-sdk/client-bedrock").ListInferenceProfilesCommand,
) {
  const summaries: NonNullable<
    import("@aws-sdk/client-bedrock").ListInferenceProfilesCommandOutput["inferenceProfileSummaries"]
  > = [];
  let nextToken: string | undefined;
  do {
    const page = await client.send(
      new ListInferenceProfilesCommand({ maxResults: 200, nextToken }),
    );
    summaries.push(...(page.inferenceProfileSummaries ?? []));
    nextToken = page.nextToken;
  } while (nextToken);
  return summaries;
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]!);
    }
  }
  const n = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: n }, () => worker()));
  return out;
}

async function probeFoundationAvailability(
  client: InstanceType<typeof import("@aws-sdk/client-bedrock").BedrockClient>,
  GetFoundationModelAvailabilityCommand: typeof import("@aws-sdk/client-bedrock").GetFoundationModelAvailabilityCommand,
  foundationIds: string[],
): Promise<Map<string, BedrockAvailability | "unknown">> {
  const map = new Map<string, BedrockAvailability | "unknown">();
  if (foundationIds.length === 0) return map;

  await mapWithConcurrency(foundationIds, 6, async id => {
    try {
      const out = await client.send(new GetFoundationModelAvailabilityCommand({ modelId: id }));
      map.set(id, {
        authorizationStatus: out.authorizationStatus,
        entitlementAvailability: out.entitlementAvailability,
        regionAvailability: out.regionAvailability,
        agreementStatus: out.agreementAvailability?.status,
      });
    } catch {
      map.set(id, "unknown");
    }
  });
  return map;
}

async function listBedrockModels(region: string, profile: string | null): Promise<CatalogModel[]> {
  return withRealAwsEndpoints(async () => {
    const {
      BedrockClient,
      ListFoundationModelsCommand,
      ListInferenceProfilesCommand,
      GetFoundationModelAvailabilityCommand,
    } = await import("@aws-sdk/client-bedrock");
    const { fromNodeProviderChain } = await import("@aws-sdk/credential-providers");

    const client = new BedrockClient({
      region,
      ...(profile ? { credentials: fromNodeProviderChain({ profile }) } : {}),
    });

    const listed = await client.send(new ListFoundationModelsCommand({ byOutputModality: "TEXT" }));
    const summaries = listed.modelSummaries ?? [];

    let profiles: Awaited<ReturnType<typeof listAllInferenceProfiles>> = [];
    try {
      profiles = await listAllInferenceProfiles(client, ListInferenceProfilesCommand);
    } catch {
      // Without profiles we still offer the on-demand ACTIVE subset.
    }

    const candidates = selectInvocableBedrockModels(summaries, profiles);
    let availability = new Map<string, BedrockAvailability | "unknown">();
    try {
      availability = await probeFoundationAvailability(
        client,
        GetFoundationModelAvailabilityCommand,
        uniqueFoundationModelIds(candidates),
      );
    } catch {
      // Keep the listed set if the availability API is denied for the whole call.
    }

    return applyBedrockAvailability(candidates, availability).filter(m => {
      const foundation = candidates.find(c => c.model.id === m.id)?.foundationModelId;
      return !isBedrockIdDenied(m.id, foundation);
    });
  });
}

async function listGroqModels(apiKey: string): Promise<CatalogModel[]> {
  let res: Response;
  try {
    res = await fetch("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (err) {
    throw new Error(formatGroqConnectivityError(err));
  }
  if (!res.ok) {
    throw new Error(formatGroqConnectivityError(new Error(`Groq models list failed (${res.status})`)));
  }
  const body = (await res.json()) as { data?: Array<{ id: string }> };
  const rows = body.data ?? [];
  return rows
    .map(m => ({
      id: m.id,
      name: m.id.split("/").pop() ?? m.id,
      provider: "groq" as const,
      modality: modalityForListedModel(m.id),
    }))
    .filter(m => m.modality !== "other")
    .sort((a, b) => a.id.localeCompare(b.id));
}

async function listOllamaModels(): Promise<CatalogModel[]> {
  const { tags } = await probeOllama(2500);
  return Promise.all(tags.map(async (name): Promise<CatalogModel> => {
    const capabilities = await ollamaModelCapabilities(name);
    const modality = capabilities && !capabilities.includes("completion") ? "other" : modalityForListedModel(name);
    return {
      id: name, name, provider: "ollama", modality,
      verification: capabilities?.includes("completion") && modality !== "other" ? "installed" : "unverified",
      note: modality === "other" ? "Ollama · not for chat" : "Ollama · local",
    };
  }));
}

export type ModelCatalog = ModelCatalogBuckets & {
  errors: string[];
  /** Providers whose list could not be loaded just now, with plain wording. */
  providerErrors?: Partial<Record<CatalogModel["provider"], string>>;
};

const CATALOG_TTL_MS = 60_000;
/** A list with a provider missing is retried soon. */
const CATALOG_ERROR_TTL_MS = 5_000;
export const KEYS_UNAVAILABLE_NOTE = "Saved keys could not be read just now. They have not been deleted.";

type Provider = CatalogModel["provider"];
type VendorProvider = Exclude<Provider, "bedrock" | "ollama">;
const VENDOR_LABELS: Record<VendorProvider, string> = {
  groq: "Groq", openai: "OpenAI", anthropic: "Anthropic", google: "Google Gemini", xai: "Grok",
};
/** The last list each provider returned, with the credential scope it was read under. */
const lastGood = new Map<Provider, { scope: string; models: CatalogModel[] }>();
let catalogCache: { at: number; value: ModelCatalog } | null = null;
let catalogInflight: Promise<ModelCatalog> | null = null;
let catalogGeneration = 0;

/** Call after provider keys change so allowlist/catalog paths see fresh Groq models. */
export function invalidateModelCatalogCache(): void {
  catalogCache = null;
  catalogInflight = null;
  catalogGeneration++;
}

/**
 * Catalog with a short TTL plus in-flight coalescing. The UI, allowlist, and
 * Settings all hit `/api/models/catalog`; without this, each caller waits on
 * Groq + Ollama + Bedrock ListFoundationModels at once and the rest of the
 * app (Knowledge, nav) looks frozen.
 */
export async function getModelCatalogCached(opts?: { fresh?: boolean }): Promise<ModelCatalog> {
  const now = Date.now();
  const ttl = Object.keys(catalogCache?.value.providerErrors ?? {}).length ? CATALOG_ERROR_TTL_MS : CATALOG_TTL_MS;
  if (!opts?.fresh && catalogCache && now - catalogCache.at < ttl) {
    return catalogCache.value;
  }
  if (!opts?.fresh && catalogInflight) return catalogInflight;
  if (opts?.fresh) invalidateModelCatalogCache();
  const generation = catalogGeneration;

  const pending = getModelCatalog().then(value => {
    if (generation === catalogGeneration) catalogCache = { at: Date.now(), value };
    return value;
  }).finally(() => {
    if (catalogInflight === pending) catalogInflight = null;
  });
  catalogInflight = pending;
  return pending;
}

/** Bad or unauthorised credentials. Anything else is treated as temporary. */
function isRejectedCredential(err: unknown): boolean {
  const text = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /\(40[13]\)|rejected this API key|AccessDenied|not authorized|UnrecognizedClient/i.test(text);
}

export async function getModelCatalog(): Promise<ModelCatalog> {
  const [row, secrets] = await Promise.all([getInstanceConfig(), resolveRuntimeSecrets()]);
  const keysUnavailable = row?.keysUnavailable === true;
  const errors: string[] = [];
  const providerErrors: NonNullable<ModelCatalog["providerErrors"]> = {};
  const scopes = new Map<Provider, ModelScopes | null>();
  const scopeFor = async (provider: Provider) => {
    if (!scopes.has(provider)) scopes.set(provider, await modelCredentialScopes(provider));
    return scopes.get(provider)!;
  };

  /** List one provider; on a temporary failure keep its last list while the credentials match. */
  const load = async (
    provider: Provider,
    list: () => Promise<CatalogModel[]>,
    onError: (err: unknown) => { error: string; note: string; fallback: CatalogModel[] },
  ): Promise<CatalogModel[]> => {
    const scope = await scopeFor(provider);
    try {
      const models = await list();
      if (scope) lastGood.set(provider, { scope: scope.current, models });
      return models;
    } catch (err) {
      const failure = onError(err);
      errors.push(failure.error);
      providerErrors[provider] = failure.note;
      const previous = lastGood.get(provider);
      const usable = previous && !isRejectedCredential(err) && (!scope || previous.scope === scope.current);
      return usable ? previous.models : failure.fallback;
    }
  };

  const loadVendor = async (
    provider: VendorProvider,
    key: string | null,
    list: (key: string) => Promise<CatalogModel[]>,
    describe: (err: unknown) => string,
  ): Promise<CatalogModel[]> => {
    const models = key
      ? await load(provider, () => list(key), err => ({
          error: describe(err),
          note: isRejectedCredential(err)
            ? `${VENDOR_LABELS[provider]} rejected the saved key when listing models.`
            : `${VENDOR_LABELS[provider]} could not list its models just now.`,
          fallback: [],
        }))
      : [];
    if (!keysUnavailable) return models;
    providerErrors[provider] = KEYS_UNAVAILABLE_NOTE;
    return key ? models : lastGood.get(provider)?.models ?? [];
  };
  const messageOr = (fallback: string) => (err: unknown) => (err instanceof Error ? err.message : fallback);

  const groqKey = secrets.externalRiskAcknowledged ? selectGroqApiKey(secrets) : null;
  const groq = await loadVendor("groq", groqKey, listGroqModels, formatGroqConnectivityError);
  const ollama = runtimeEdition() === "local" || process.env.OLLAMA_BASE_URL ? await listOllamaModels() : [];

  let bedrock: CatalogModel[] = [];
  if (await instanceCanUseBedrock()) {
    const aws = await getInstanceAwsStatus();
    bedrock = await load("bedrock", () => listBedrockModels(aws.region ?? "us-east-1", aws.profile), err => ({
      error: formatBedrockCatalogError(err, runtimeEdition()),
      note: "Amazon Bedrock could not list its models just now.",
      fallback: BEDROCK_TEXT_MODELS,
    }));
  }

  const openai = await loadVendor("openai", await resolveVendorApiKey("openai"), listOpenAIModels, messageOr("OpenAI catalog failed"));
  const anthropic = await loadVendor("anthropic", await resolveVendorApiKey("anthropic"), listAnthropicModels, messageOr("Anthropic catalog failed"));
  const google = await loadVendor("google", await resolveVendorApiKey("google"), listGoogleModels, messageOr("Google catalog failed"));
  const xai = await loadVendor("xai", await resolveVendorApiKey("xai"), listXaiModels, messageOr("Grok catalog failed"));

  const buckets = { groq, bedrock, ollama, openai, anthropic, google, xai };
  const records = await getModelAvailability();
  await Promise.all((Object.keys(buckets) as Array<keyof typeof buckets>).map(async provider => {
    if (!buckets[provider].length) return;
    const scope = await scopeFor(provider);
    buckets[provider] = buckets[provider].map(model =>
      withModelAvailability(model, records[modelKey(model)], scope?.accepted ?? null));
  }));
  return { ...buckets, errors, providerErrors };
}
