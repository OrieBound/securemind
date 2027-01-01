/**
 * Persist list-rate overrides without a Prisma migration:
 * hosted Dynamo InstanceConfig JSON, local `.data/pricing-overrides.json`.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hostedInstanceConfig } from "@/lib/instance-config-hosted";
import { isHostedRuntime } from "@/lib/runtime-env";
import { parseRateOverrides, type RateOverrideMap } from "./rate-overrides";

function localOverridesPath(): string {
  if (process.env.PRICING_OVERRIDES_FILE?.trim()) {
    return process.env.PRICING_OVERRIDES_FILE.trim();
  }
  return join(".data", "pricing-overrides.json");
}

/** No file means no overrides. A file that cannot be read or parsed throws. */
function readLocalOverridesFile(): RateOverrideMap {
  let text: string;
  try {
    text = readFileSync(localOverridesPath(), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw err;
  }
  let stored: unknown = null;
  try {
    stored = JSON.parse(text);
  } catch {
    // Reported below; the parse error can quote the file.
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) {
    throw new Error("The saved price overrides could not be read.");
  }
  return parseRateOverrides(stored);
}

function writeLocalOverridesFile(map: RateOverrideMap): void {
  const file = localOverridesPath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(map, null, 2)}\n`, "utf8");
}

/**
 * Throws when the saved overrides cannot be read, so "could not read" is never shown, and then
 * saved, as "none". Cost estimates catch this and use list prices.
 */
export async function getPricingRateOverrides(): Promise<RateOverrideMap> {
  if (isHostedRuntime()) {
    const row = await hostedInstanceConfig().get();
    return parseRateOverrides(row?.pricingRateOverrides);
  }
  return readLocalOverridesFile();
}

export async function savePricingRateOverrides(
  map: RateOverrideMap,
  updatedByUserId: string,
): Promise<RateOverrideMap> {
  if (isHostedRuntime()) {
    const row = await hostedInstanceConfig().merge({
      pricingRateOverrides: map,
      updatedByUserId,
    });
    return parseRateOverrides(row.pricingRateOverrides);
  }
  writeLocalOverridesFile(map);
  return map;
}
