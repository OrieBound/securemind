/**
 * Admin-pasted vendor API keys on hosted installs.
 * Parameter Store (SecureString) holds the values; InstanceConfig / Dynamo does not.
 *
 * Local / on-prem still uses encrypted InstanceConfig (secret-at-rest).
 * AWS access keys are never stored here.
 */

import { GetParameterCommand, PutParameterCommand, SSMClient } from "@aws-sdk/client-ssm";
import { secretRef, type SecretRef } from "@/lib/aws-secrets";
import { withRealAwsEndpoints } from "@/lib/aws-credentials";
import { isHostedRuntime } from "@/lib/runtime-env";
import type { DetectedKeyKind } from "@/lib/provider-key-detect";

export type VendorExtraKey = {
  id: string;
  kind: DetectedKeyKind;
  label: string;
  secret: string;
  region?: string | null;
  createdAt: string;
};

export type VendorKeyBundle = {
  groqApiKey: string | null;
  extra: VendorExtraKey[];
};

const EMPTY: VendorKeyBundle = { groqApiKey: null, extra: [] };

/**
 * In-process SM cache. Empty snapshots must not stick: Amplify SSR workers that
 * GetSecretValue before a Put (voice setup, Providers paste) would keep showing
 * "Not configured" / "No vendor keys stored yet" after the secret actually has a key.
 */
const CACHE_TTL_MS = 3_000;
let cache: VendorKeyBundle | null = null;
let cacheAt = 0;
let testStore: VendorKeyBundle | null | undefined;

function cloneBundle(bundle: VendorKeyBundle): VendorKeyBundle {
  return {
    groqApiKey: bundle.groqApiKey,
    extra: bundle.extra.map(k => ({ ...k })),
  };
}

function bundleIsEmpty(bundle: VendorKeyBundle): boolean {
  return !bundle.groqApiKey && bundle.extra.length === 0;
}

/** Exported for tests — empty reads are never a cache hit. */
export function vendorKeyCacheIsLive(
  snapshot: VendorKeyBundle | null,
  savedAt: number,
  now: number,
  ttlMs = CACHE_TTL_MS,
): boolean {
  if (!snapshot || bundleIsEmpty(snapshot)) return false;
  return now - savedAt < ttlMs;
}

/** Where the keys are stored: the VENDOR_KEYS_PARAM parameter. */
export function vendorKeysRef(): SecretRef | null {
  return secretRef("VENDOR_KEYS_PARAM");
}

/** Tests only — in-memory stand-in for Parameter Store. */
export function resetVendorKeyStoreForTests(bundle?: VendorKeyBundle | null): void {
  cache = null;
  cacheAt = 0;
  testStore = bundle === undefined ? undefined : bundle;
}

function region(): string {
  return (
    process.env.AWS_REGION ||
    process.env.AWS_DEFAULT_REGION ||
    process.env.COGNITO_REGION ||
    "us-east-1"
  );
}

async function readStored(ref: SecretRef): Promise<string | null> {
  const out = await new SSMClient({ region: region() }).send(
    new GetParameterCommand({ Name: ref.id, WithDecryption: true }),
  );
  return out.Parameter?.Value ?? null;
}

async function writeStored(ref: SecretRef, value: string): Promise<void> {
  // Advanced tier so a long list of keys fits (8 KB, not 4 KB). Overwrite keeps one parameter.
  await new SSMClient({ region: region() }).send(
    new PutParameterCommand({ Name: ref.id, Value: value, Type: "SecureString", Overwrite: true, Tier: "Advanced" }),
  );
}

export function parseVendorKeyBundle(raw: unknown): VendorKeyBundle {
  if (!raw || typeof raw !== "object") return { ...EMPTY, extra: [] };
  const o = raw as Record<string, unknown>;
  const groq =
    typeof o.groqApiKey === "string" && o.groqApiKey.trim() ? o.groqApiKey.trim() : null;
  const extra: VendorExtraKey[] = [];
  if (Array.isArray(o.extra)) {
    for (const row of o.extra) {
      if (!row || typeof row !== "object") continue;
      const r = row as Record<string, unknown>;
      if (typeof r.id !== "string" || typeof r.secret !== "string" || !r.secret.trim()) continue;
      extra.push({
        id: r.id,
        kind: (typeof r.kind === "string" ? r.kind : "unknown") as DetectedKeyKind,
        label: typeof r.label === "string" ? r.label : "key",
        secret: r.secret.trim(),
        region: typeof r.region === "string" ? r.region : null,
        createdAt: typeof r.createdAt === "string" ? r.createdAt : new Date().toISOString(),
      });
    }
  }
  return { groqApiKey: groq, extra };
}

/** The stored keys could not be read. Not the same as there being none. Carries no stored data. */
export class VendorKeysUnreadableError extends Error {
  constructor(reason: string) {
    super(`The stored vendor keys could not be read (${reason}).`);
    this.name = "VendorKeysUnreadableError";
  }
}

function decodeStored(raw: string): VendorKeyBundle {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Early installs stored the Groq key on its own, without JSON.
    if (/^gsk_[A-Za-z0-9_-]+$/.test(raw)) return { groqApiKey: raw, extra: [] };
    throw new VendorKeysUnreadableError("the stored value is not valid");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new VendorKeysUnreadableError("the stored value is not valid");
  }
  return parseVendorKeyBundle(parsed);
}

/**
 * Empty only when there really are no keys. Any other problem throws, so a caller can never
 * save over keys it failed to read. `fresh` skips the cache (use it before writing).
 */
export async function readVendorKeyBundle(opts?: { fresh?: boolean }): Promise<VendorKeyBundle> {
  if (!isHostedRuntime()) return { groqApiKey: null, extra: [] };
  if (testStore !== undefined) {
    return cloneBundle(testStore ?? EMPTY);
  }
  if (!opts?.fresh && vendorKeyCacheIsLive(cache, cacheAt, Date.now())) {
    return cloneBundle(cache!);
  }
  const ref = vendorKeysRef();
  if (!ref) return { groqApiKey: null, extra: [] };

  const raw = await withRealAwsEndpoints(async () => {
    try {
      return (await readStored(ref))?.trim() ?? "";
    } catch (err) {
      const name = err instanceof Error ? err.name : "unknown error";
      if (name === "ParameterNotFound") return "";
      throw new VendorKeysUnreadableError(name);
    }
  });
  const bundle = raw ? decodeStored(raw) : { groqApiKey: null, extra: [] };
  if (bundleIsEmpty(bundle)) {
    cache = null;
    cacheAt = 0;
  } else {
    cache = bundle;
    cacheAt = Date.now();
  }
  return cloneBundle(bundle);
}

export async function writeVendorKeyBundle(bundle: VendorKeyBundle): Promise<void> {
  if (!isHostedRuntime()) return;
  const next: VendorKeyBundle = {
    groqApiKey: bundle.groqApiKey?.trim() || null,
    extra: bundle.extra.filter(k => k.secret.trim()),
  };
  if (testStore !== undefined) {
    testStore = next;
    cache = next;
    cacheAt = Date.now();
    return;
  }
  const ref = vendorKeysRef();
  if (!ref) {
    throw new Error(
      "VENDOR_KEYS_PARAM is not set. Redeploy so Admin-pasted vendor keys go to Parameter Store.",
    );
  }
  await withRealAwsEndpoints(async () => {
    await writeStored(
      ref,
      JSON.stringify({
        groqApiKey: next.groqApiKey,
        extra: next.extra,
      }),
    );
  });
  cache = next;
  cacheAt = Date.now();
}
