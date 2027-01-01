export const runtime = "nodejs";

/**
 * One model of the one-time setup sweep.
 *
 * The browser calls this in a loop after a vendor key is saved. Each call
 * checks the next listed chat model that this key has not already been
 * checked against. Account-wide failures (no credits, provider unreachable)
 * stop the sweep without marking every model failed. `countOnly` reports how
 * many would be checked and runs nothing.
 */

import { NextRequest } from "next/server";
import { getIdentity, identityErrorResponse } from "@/lib/identity";
import { requireAdmin } from "@/lib/roles";
import { getModelCatalogCached, KEYS_UNAVAILABLE_NOTE } from "@/lib/models/catalog";
import { modelKey, withModelAvailability } from "@/lib/models/model-availability";
import {
  getModelAvailability,
  modelCredentialScopes,
  patchModelAvailability,
} from "@/lib/models/model-availability-store";
import { checkModelReachability } from "@/lib/models/reachability";
import { isAccountWideSetupStop, modelsAwaitingSetupCheck, triedRecently } from "@/lib/models/setup-check";
import { isModelUnusableCode } from "@/lib/models/test-diagnose";
import { isBedrockIdDenied } from "@/lib/models/bedrock-denylist";
import { instanceCanUseBedrock } from "@/lib/instance-config";
import { isWiredVendorKind, type WiredVendorKind } from "@/lib/vendor-providers";
import type { CatalogModel } from "@/lib/models/catalog-shared";
import type { ModelCatalog } from "@/lib/models/catalog";

function listedFor(provider: WiredVendorKind | "bedrock", catalog: ModelCatalog): CatalogModel[] {
  if (provider === "bedrock") return catalog.bedrock.filter(m => !isBedrockIdDenied(m.id));
  if (provider === "groq") return catalog.groq;
  if (provider === "google") return catalog.google;
  if (provider === "openai") return catalog.openai;
  if (provider === "anthropic") return catalog.anthropic;
  return catalog.xai;
}

export async function POST(req: NextRequest) {
  try {
    const identity = await getIdentity(req);
    requireAdmin(identity);

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const provider = typeof body.provider === "string" ? body.provider.trim() : "";
    if (provider !== "bedrock" && !isWiredVendorKind(provider)) {
      return Response.json({ error: "provider is required" }, { status: 400 });
    }
    if (provider === "bedrock" && !(await instanceCanUseBedrock())) {
      return Response.json({ error: "Amazon Bedrock is not turned on or not available here." }, { status: 403 });
    }
    const finished = (extra: { stopped?: boolean; remaining?: number; code?: string; message?: string } = {}) =>
      Response.json({
        done: true,
        stopped: false,
        provider,
        modelId: null,
        ok: null,
        remaining: 0,
        code: null,
        message: null,
        ...extra,
      });

    const catalog = await getModelCatalogCached({ fresh: body.fresh === true });
    const [records, scopes] = await Promise.all([
      getModelAvailability(),
      modelCredentialScopes(provider),
    ]);
    if (!scopes) {
      // Nothing could be saved, so the sweep would never end.
      return finished({ stopped: true, code: "keys_unavailable", message: KEYS_UNAVAILABLE_NOTE });
    }
    // A re-check also looks again at models whose last check failed, once each per run.
    const recheckBefore = typeof body.recheckSince === "number" && Number.isFinite(body.recheckSince)
      ? body.recheckSince
      : undefined;
    const awaiting = modelsAwaitingSetupCheck(
      listedFor(provider, catalog)
        .filter(model => model.provider === provider)
        .map(model => withModelAvailability(model, records[modelKey(model)], scopes.accepted)),
      { recheckBefore },
    );
    const pending = awaiting.filter(model => {
      const attempt = records[modelKey(model)]?.attempt;
      return !(attempt && scopes.accepted.includes(attempt.scope) && triedRecently(attempt.at, recheckBefore));
    });
    if (body.countOnly === true) {
      return Response.json({
        done: pending.length === 0,
        stopped: false,
        provider,
        modelId: null,
        ok: null,
        remaining: pending.length,
        code: null,
        message: null,
      });
    }
    if (pending.length === 0) {
      return awaiting.length === 0 ? finished() : finished({
        stopped: true,
        code: "not_checked",
        message: `${awaiting.length} ${awaiting.length === 1 ? "model" : "models"} could not be checked just now. Try again in a few minutes.`,
      });
    }

    const next = pending[0]!;
    const result = await checkModelReachability({
      modelId: next.id,
      providerHint: provider,
      signal: req.signal,
      userId: identity.userId,
      touchCatalogCache: false,
    });
    const stopped = isAccountWideSetupStop(result.code, result.message);
    // Not saved as a check, and not the whole account: note the try so the sweep moves on.
    if (!result.ok && !stopped && !isModelUnusableCode(result.code)) {
      await patchModelAvailability(
        { id: next.id, provider: next.provider },
        { attempt: { at: new Date().toISOString(), scope: scopes.current } },
        identity.userId,
      );
    }
    return Response.json({
      done: stopped,
      stopped,
      provider,
      modelId: result.modelId,
      ok: result.ok,
      remaining: Math.max(0, pending.length - (stopped ? 0 : 1)),
      code: result.code ?? null,
      message: result.message ?? null,
    });
  } catch (err) {
    const res = identityErrorResponse(err);
    if (res) return res;
    throw err;
  }
}
