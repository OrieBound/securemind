/**
 * Hosted InstanceConfig on the fragments table (no Postgres).
 * Vendor API keys are not stored here — Parameter Store holds them
 * (`VENDOR_KEYS_PARAM`). This row is non-secret settings only.
 */

import type { AttributeValue } from "@aws-sdk/client-dynamodb";
import { ATTR } from "@/lib/storage/dynamodb-schema";
import {
  createDynamoDriver,
  type HostedDriver,
} from "@/lib/workspaces/hosted-dynamo";
import type { InstanceConfigRow } from "@/lib/instance-config";
import { parseVoiceSttChoice } from "@/lib/transcribe/backend";

const PK = "app#instance";
const SK = "cfg#singleton";
const CATEGORY = "instance_config";

type Stored = {
  id: string;
  primaryProvider: string;
  groqApiKey: string | null;
  awsProfile: string | null;
  allowRealAws: boolean;
  bedrockRegion: string | null;
  bedrockChatModel: string | null;
  extraProviderKeys: unknown;
  externalRiskAckAt: string | null;
  piiSensitivity: string;
  safeTerms: unknown;
  pendingPiiSensitivity: string | null;
  pendingSafeTerms: unknown;
  pendingProposedByUserId: string | null;
  pendingProposedAt: string | null;
  pendingNote: string | null;
  defaultMonthlyCostCapUsd: number;
  ownerUserId: string | null;
  setupCompletedAt: string | null;
  setupClaimUsedAt: string | null;
  storageBackend: string | null;
  voiceSttChoice: string | null;
  voiceSttAudioAckAt: string | null;
  portalName?: string | null;
  portalTagline?: string | null;
  portalLogoAt?: string | null;
  pricingRateOverrides?: unknown;
  modelAvailability?: unknown;
  taskModels?: unknown;
  updatedAt: string;
  updatedByUserId: string | null;
};

function iso(d: Date | string | null | undefined): string | null {
  if (!d) return null;
  return d instanceof Date ? d.toISOString() : d;
}

function asDate(v: string | null | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Missing key means "never set" (default phrase). Empty string hides the line. */
function storedPortalTagline(raw: Stored): string | null {
  if (!Object.prototype.hasOwnProperty.call(raw, "portalTagline") || raw.portalTagline == null) {
    return null;
  }
  return typeof raw.portalTagline === "string" ? raw.portalTagline : null;
}

export function emptyInstanceConfigRow(): InstanceConfigRow {
  return {
    id: "singleton",
    primaryProvider: "auto",
    groqApiKey: null,
    awsProfile: null,
    allowRealAws: false,
    bedrockRegion: null,
    bedrockChatModel: null,
    extraProviderKeys: null,
    externalRiskAckAt: null,
    piiSensitivity: "balanced",
    safeTerms: null,
    pendingPiiSensitivity: null,
    pendingSafeTerms: null,
    pendingProposedByUserId: null,
    pendingProposedAt: null,
    pendingNote: null,
    defaultMonthlyCostCapUsd: 10,
    ownerUserId: null,
    setupCompletedAt: null,
    setupClaimUsedAt: null,
    storageBackend: "dynamodb",
    voiceSttChoice: null,
    voiceSttAudioAckAt: null,
    portalName: null,
    portalTagline: null,
    portalLogoAt: null,
    pricingRateOverrides: null,
    updatedAt: new Date(),
    updatedByUserId: null,
  };
}

function toStored(row: InstanceConfigRow): Stored {
  return {
    id: row.id,
    primaryProvider: row.primaryProvider,
    groqApiKey: null,
    awsProfile: row.awsProfile,
    allowRealAws: Boolean(row.allowRealAws),
    bedrockRegion: row.bedrockRegion,
    bedrockChatModel: row.bedrockChatModel,
    extraProviderKeys: null,
    externalRiskAckAt: iso(row.externalRiskAckAt),
    piiSensitivity: row.piiSensitivity,
    safeTerms: row.safeTerms,
    pendingPiiSensitivity: row.pendingPiiSensitivity,
    pendingSafeTerms: row.pendingSafeTerms,
    pendingProposedByUserId: row.pendingProposedByUserId,
    pendingProposedAt: iso(row.pendingProposedAt),
    pendingNote: row.pendingNote,
    defaultMonthlyCostCapUsd: row.defaultMonthlyCostCapUsd,
    ownerUserId: row.ownerUserId,
    setupCompletedAt: iso(row.setupCompletedAt),
    setupClaimUsedAt: iso(row.setupClaimUsedAt),
    storageBackend: row.storageBackend,
    voiceSttChoice: row.voiceSttChoice,
    voiceSttAudioAckAt: iso(row.voiceSttAudioAckAt),
    portalName: row.portalName,
    portalTagline: row.portalTagline,
    portalLogoAt: iso(row.portalLogoAt),
    pricingRateOverrides: row.pricingRateOverrides ?? null,
    modelAvailability: row.modelAvailability ?? null,
    taskModels: row.taskModels ?? null,
    updatedAt: iso(row.updatedAt) ?? new Date().toISOString(),
    updatedByUserId: row.updatedByUserId,
  };
}

function fromStored(raw: Stored): InstanceConfigRow {
  return {
    id: raw.id || "singleton",
    primaryProvider: raw.primaryProvider || "auto",
    groqApiKey: raw.groqApiKey,
    awsProfile: raw.awsProfile,
    allowRealAws: Boolean(raw.allowRealAws),
    bedrockRegion: raw.bedrockRegion,
    bedrockChatModel: raw.bedrockChatModel,
    extraProviderKeys: raw.extraProviderKeys,
    externalRiskAckAt: asDate(raw.externalRiskAckAt),
    piiSensitivity: raw.piiSensitivity || "balanced",
    safeTerms: raw.safeTerms,
    pendingPiiSensitivity: raw.pendingPiiSensitivity,
    pendingSafeTerms: raw.pendingSafeTerms,
    pendingProposedByUserId: raw.pendingProposedByUserId,
    pendingProposedAt: asDate(raw.pendingProposedAt),
    pendingNote: raw.pendingNote,
    defaultMonthlyCostCapUsd:
      typeof raw.defaultMonthlyCostCapUsd === "number" ? raw.defaultMonthlyCostCapUsd : 10,
    ownerUserId: raw.ownerUserId,
    setupCompletedAt: asDate(raw.setupCompletedAt),
    setupClaimUsedAt: asDate(raw.setupClaimUsedAt),
    storageBackend: raw.storageBackend,
    voiceSttChoice: parseVoiceSttChoice(raw.voiceSttChoice),
    voiceSttAudioAckAt: asDate(raw.voiceSttAudioAckAt),
    portalName: typeof raw.portalName === "string" && raw.portalName.trim() ? raw.portalName : null,
    portalTagline: storedPortalTagline(raw),
    portalLogoAt: asDate(raw.portalLogoAt),
    pricingRateOverrides: raw.pricingRateOverrides ?? null,
    modelAvailability: raw.modelAvailability ?? null,
    taskModels: raw.taskModels ?? null,
    updatedAt: asDate(raw.updatedAt) ?? new Date(),
    updatedByUserId: raw.updatedByUserId,
  };
}

const MERGE_ATTEMPTS = 6;

const KEY_LOCK_SK = "keys#lock";
/** How long a lock lasts if its holder dies. */
const KEY_LOCK_TTL_MS = 20_000;
const KEY_LOCK_WAIT_MS = 5_000;
/** A holder closer than this to expiry must not start writing. */
const KEY_LOCK_WRITE_MARGIN_MS = 10_000;

export type KeyLock = {
  /** False once it is too late to write safely. */
  stillHeld(): boolean;
  /** Frees only this holder's lock. Never throws. */
  release(): Promise<void>;
};

function lockExpiry(json: string | undefined): number {
  try {
    const value = (JSON.parse(json ?? "") as { expiresAt?: unknown }).expiresAt;
    return typeof value === "number" ? value : 0;
  } catch {
    return 0;
  }
}

/** Null only when there is no row. A row that cannot be read throws, so it is never overwritten. */
function parseStored(item: Record<string, AttributeValue> | null): InstanceConfigRow | null {
  if (!item) return null;
  const json = item[ATTR.content]?.S;
  let stored: unknown = null;
  try {
    stored = json ? JSON.parse(json) : null;
  } catch {
    stored = null;
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    // The parse error is dropped on purpose: it can quote the stored text.
    throw new Error("The stored instance settings could not be read.");
  }
  return fromStored(stored as Stored);
}

function toItem(stored: Stored): Record<string, AttributeValue> {
  return {
    [ATTR.userId]: { S: "instance" },
    [ATTR.category]: { S: CATEGORY },
    [ATTR.content]: { S: JSON.stringify(stored) },
  };
}

/** The entries of `current` that `wanted` still lists. */
function keptEntries(current: unknown, wanted: unknown): unknown[] | null {
  if (!Array.isArray(current) || !Array.isArray(wanted)) return null;
  const listed = new Set(wanted.map(entry => JSON.stringify(entry)));
  const kept = current.filter(entry => listed.has(JSON.stringify(entry)));
  return kept.length > 0 ? kept : null;
}

/** The settings to change, or a function that works them out from the current row. */
export type InstanceConfigChange =
  | Record<string, unknown>
  | ((current: InstanceConfigRow) => Record<string, unknown>);

export function createHostedInstanceConfigStore(driver: HostedDriver) {
  const readItem = () => driver.get(PK, SK, { consistent: true });

  async function get(): Promise<InstanceConfigRow | null> {
    return parseStored(await readItem());
  }

  async function put(row: InstanceConfigRow): Promise<void> {
    await driver.put(PK, SK, toItem(toStored({ ...row, id: "singleton", updatedAt: new Date() })));
  }

  async function ensure(): Promise<InstanceConfigRow> {
    const existing = await get();
    if (existing) return existing;
    const created = emptyInstanceConfigRow();
    if (await driver.putIfAbsent(PK, SK, toItem(toStored(created)))) return created;
    const raced = await get();
    if (!raced) throw new Error("The instance settings could not be created.");
    return raced;
  }

  /**
   * Change some settings. Saves only if nobody else saved since the row was read, otherwise reads
   * again and retries, so a function `change` may run more than once.
   */
  async function merge(change: InstanceConfigChange): Promise<InstanceConfigRow> {
    for (let attempt = 0; attempt < MERGE_ATTEMPTS; attempt++) {
      if (attempt > 0) {
        await new Promise(resolve => setTimeout(resolve, Math.random() * 40 * attempt));
      }
      const item = await readItem();
      const current = parseStored(item) ?? emptyInstanceConfigRow();
      const partial = typeof change === "function" ? change(current) : change;
      const next = {
        ...current,
        ...partial,
        id: "singleton",
        updatedAt: new Date(),
      } as InstanceConfigRow;
      // Keys never go into this row. Ones left by an older version stay until explicitly cleared,
      // so an unrelated save cannot erase them before they reach Parameter Store.
      // A change may keep or drop what is already there, never add to it.
      next.groqApiKey =
        !("groqApiKey" in partial) || partial.groqApiKey === current.groqApiKey
          ? current.groqApiKey
          : null;
      next.extraProviderKeys =
        "extraProviderKeys" in partial
          ? keptEntries(current.extraProviderKeys, partial.extraProviderKeys)
          : current.extraProviderKeys;
      const stored: Stored = {
        ...toStored(next),
        groqApiKey: next.groqApiKey,
        extraProviderKeys: next.extraProviderKeys,
      };
      const previous = item ? (item[ATTR.content]?.S ?? null) : null;
      if (await driver.putIfUnchanged(PK, SK, toItem(stored), previous)) return next;
    }
    throw new Error("The settings were being changed at the same time and were not saved. Try again.");
  }

  /**
   * One saver at a time for the vendor keys, across servers: the Parameter Store write itself is
   * unconditional. Throws when the lock stays busy.
   */
  async function lockKeys(): Promise<KeyLock> {
    const owner = crypto.randomUUID();
    const giveUpAt = Date.now() + KEY_LOCK_WAIT_MS;
    for (;;) {
      const item = await driver.get(PK, KEY_LOCK_SK, { consistent: true });
      const previous = item ? (item[ATTR.content]?.S ?? "") : null;
      if (previous === null || lockExpiry(previous) <= Date.now()) {
        const expiresAt = Date.now() + KEY_LOCK_TTL_MS;
        const mine = JSON.stringify({ owner, expiresAt });
        const lockItem = (content: string) => ({
          [ATTR.userId]: { S: "instance" },
          [ATTR.category]: { S: CATEGORY },
          [ATTR.content]: { S: content },
        });
        if (await driver.putIfUnchanged(PK, KEY_LOCK_SK, lockItem(mine), previous)) {
          return {
            stillHeld: () => Date.now() < expiresAt - KEY_LOCK_WRITE_MARGIN_MS,
            async release() {
              try {
                // Conditional on our own content, so a newer holder is left alone.
                const free = JSON.stringify({ owner, expiresAt: 0 });
                await driver.putIfUnchanged(PK, KEY_LOCK_SK, lockItem(free), mine);
              } catch (err) {
                console.warn(
                  "[instance-config] key lock not released, it will expire:",
                  err instanceof Error ? err.name : "unknown error",
                );
              }
            },
          };
        }
      }
      if (Date.now() >= giveUpAt) throw new Error("Another key save is still in progress.");
      await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 200));
    }
  }

  /** One-time lock for the first-run claim. True for exactly one caller. */
  async function reserveClaim(): Promise<boolean> {
    return driver.putIfAbsent(PK, "claim#lock", {
      [ATTR.userId]: { S: "instance" },
      [ATTR.category]: { S: CATEGORY },
      [ATTR.content]: { S: JSON.stringify({ at: new Date().toISOString() }) },
    });
  }

  async function releaseClaim(): Promise<void> {
    await driver.delete(PK, "claim#lock");
  }

  return { get, put, ensure, merge, lockKeys, reserveClaim, releaseClaim };
}

export type HostedInstanceConfigStore = ReturnType<typeof createHostedInstanceConfigStore>;

let singleton: HostedInstanceConfigStore | null = null;

export function hostedInstanceConfig(): HostedInstanceConfigStore {
  singleton ??= createHostedInstanceConfigStore(createDynamoDriver());
  return singleton;
}
