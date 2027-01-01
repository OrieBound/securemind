import type { CatalogModel } from "./catalog-shared";

/** How long a failed check counts. A passed check does not expire with time. */
export const VERIFICATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export type ModelAvailabilityRecord = {
  hidden?: boolean;
  verification?: { ok: boolean; checkedAt: string; scope: string; code?: string };
  /** A setup sweep could not decide this model. Only stops the sweep asking again straight away. */
  attempt?: { at: string; scope: string };
};
export type ModelAvailabilityMap = Record<string, ModelAvailabilityRecord>;

export function modelKey(model: Pick<CatalogModel, "provider" | "id">): string {
  return `${model.provider}:${model.id}`;
}

export function withModelAvailability(
  model: CatalogModel,
  record: ModelAvailabilityRecord | undefined,
  /** Accepted credential scopes, or null when the credentials could not be read. */
  scope: string | readonly string[] | null,
  now = Date.now(),
): CatalogModel {
  const check = record?.verification;
  const age = check ? now - Date.parse(check.checkedAt) : Infinity;
  // An unknown scope must not look like a changed key.
  const sameScope = Boolean(check) && (scope === null ||
    (typeof scope === "string" ? check!.scope === scope : scope.includes(check!.scope)));
  const current = check && sameScope && (check.ok || (age >= 0 && age < VERIFICATION_TTL_MS));
  const installed = model.provider === "ollama" && model.verification === "installed";
  return {
    ...model,
    hidden: record?.hidden === true,
    verification: current ? (check.ok ? "verified" : "failed")
      : installed ? "installed" : "unverified",
    checkedAt: current ? check.checkedAt : undefined,
    verificationCode: current ? check.code : undefined,
    needsRecheck: check?.ok && !sameScope && !installed ? true : undefined,
  };
}

export type ModelSelectionStatus = { ready: boolean; notForChat: boolean; label?: string };

/** Chat menus use a passed test or an installed local model. Untested cloud models stay in Settings. */
export function catalogSelectionStatus(model: CatalogModel): ModelSelectionStatus {
  if (model.modality === "other") return { ready: false, notForChat: true, label: "Not for chat" };
  if (model.hidden) return { ready: false, notForChat: false, label: "Hidden" };
  if (model.access === "needs_enablement") return { ready: false, notForChat: false, label: "Enable in AWS" };
  if (model.verification === "failed") return { ready: false, notForChat: false, label: "Check failed" };
  if (model.verification === "verified" || model.verification === "installed") {
    return { ready: true, notForChat: false };
  }
  return { ready: false, notForChat: false, label: "Not in menus" };
}
