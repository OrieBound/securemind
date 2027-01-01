/** Non-secret instance settings, following the pricing override storage path. */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { hostedInstanceConfig } from "@/lib/instance-config-hosted";
import { isHostedRuntime } from "@/lib/runtime-env";
import { getInstanceAwsStatus, getInstanceConfig, resolveRuntimeSecrets } from "@/lib/instance-config";
import { selectGroqApiKey } from "./groq";
import { resolveVendorApiKey } from "./vendor-secrets";
import type { CatalogModel } from "./catalog-shared";
import { modelKey, type ModelAvailabilityMap, type ModelAvailabilityRecord } from "./model-availability";

function filePath() {
  // Compose mounts /data and places INSTANCE_KEY_FILE there. Keep these
  // non-secret settings on the same persistent volume, outside the app image.
  const keyFile = process.env.INSTANCE_KEY_FILE?.trim();
  return join(keyFile ? dirname(keyFile) : ".data", "model-availability.json");
}

export async function getModelAvailability(): Promise<ModelAvailabilityMap> {
  if (isHostedRuntime()) {
    return ((await hostedInstanceConfig().get())?.modelAvailability ?? {}) as ModelAvailabilityMap;
  }
  try {
    return JSON.parse(readFileSync(filePath(), "utf8")) as ModelAvailabilityMap;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
}

let writeQueue: Promise<unknown> = Promise.resolve();
export function patchModelAvailability(
  model: Pick<CatalogModel, "provider" | "id">,
  patch: ModelAvailabilityRecord,
  userId: string,
): Promise<void> {
  const key = modelKey(model);
  const apply = (records: ModelAvailabilityMap): ModelAvailabilityMap => {
    const previous = records[key];
    const next = { ...previous, ...patch };
    // A result from a later check stays, even when an earlier check finishes after it.
    const saved = previous?.verification;
    if (saved && patch.verification && Date.parse(saved.checkedAt) > Date.parse(patch.verification.checkedAt)) {
      next.verification = saved;
    }
    return { ...records, [key]: next };
  };
  const operation = writeQueue.then(async () => {
    if (isHostedRuntime()) {
      // The function runs against the stored row (again after a conflict), so checks made on
      // other servers at the same time are not overwritten.
      await hostedInstanceConfig().merge(current => ({
        modelAvailability: apply((current.modelAvailability ?? {}) as ModelAvailabilityMap),
        updatedByUserId: userId,
      }));
    } else {
      const records = apply(await getModelAvailability());
      const file = filePath();
      mkdirSync(dirname(file), { recursive: true });
      const temporary = `${file}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify(records), "utf8");
      renameSync(temporary, file);
    }
  });
  writeQueue = operation.catch(() => {});
  return operation;
}

/** `current` is written by new checks. `accepted` also holds older forms that still count. */
export type ModelScopes = { current: string; accepted: string[] };

function fingerprint(provider: CatalogModel["provider"], material: unknown): string {
  return createHash("sha256").update(JSON.stringify([provider, material])).digest("hex");
}

/**
 * Bedrock is scoped to profile and region only. The caller identity is left out: a failed STS
 * lookup, or the chat Lambda using a different role, must not undo a check.
 */
async function bedrockScopes(): Promise<ModelScopes | null> {
  const row = await getInstanceConfig();
  if (row?.settingsUnavailable) return null;
  const profile = row?.awsProfile?.trim() || process.env.AWS_PROFILE?.trim() || null;
  const region = row?.bedrockRegion?.trim() || process.env.AWS_REGION?.trim() ||
    process.env.AWS_DEFAULT_REGION?.trim() || null;
  const current = fingerprint("bedrock", [profile, region ?? "us-east-1"]);
  // Checks saved before this change also hashed the account and role (null if STS had failed).
  const accepted = [current, fingerprint("bedrock", [profile, region, null, null])];
  try {
    const aws = await getInstanceAwsStatus();
    if (aws.caller) {
      accepted.push(fingerprint("bedrock", [aws.profile, aws.region, aws.caller.accountId, aws.caller.roleName]));
    }
  } catch {
    // Only older records need the caller.
  }
  return { current, accepted };
}

/**
 * Fingerprints never leave the server. A changed key or region invalidates its checks.
 * Null means the saved keys or settings could not be read, so nothing can be said about the scope.
 */
export async function modelCredentialScopes(provider: CatalogModel["provider"]): Promise<ModelScopes | null> {
  if (provider === "bedrock") return bedrockScopes();
  let material: unknown;
  if (provider === "ollama") {
    material = process.env.OLLAMA_BASE_URL ?? "http://localhost:11434";
  } else {
    if ((await getInstanceConfig())?.keysUnavailable) return null;
    material = provider === "groq"
      ? selectGroqApiKey(await resolveRuntimeSecrets())
      : await resolveVendorApiKey(provider);
  }
  const current = fingerprint(provider, material);
  return { current, accepted: [current] };
}
