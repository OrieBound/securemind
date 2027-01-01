import { recordAudit } from "@/lib/audit-log";
export const runtime = "nodejs";

import { NextRequest } from "next/server";
import { getIdentity, identityErrorResponse } from "@/lib/identity";
import { isAdminRole, requireAdmin } from "@/lib/roles";
import {
  applySecurityPolicy,
  clearPendingProposal,
  getSecurityPolicy,
  normalizeSafeTermsInput,
  proposeSecurityPolicy,
} from "@/lib/security-policy";
import { parsePiiSensitivityTier } from "@/lib/pii";

function unavailableResponse(err: unknown): Response | null {
  if (!(err instanceof Error) || err.name !== "SecurityPolicyUnavailableError") return null;
  return Response.json({ error: err.message }, { status: 503 });
}

export async function GET(req: NextRequest) {
  try {
    const identity = await getIdentity(req);
    const policy = await getSecurityPolicy();
    return Response.json({
      ...policy,
      role: identity.role,
      canEdit: isAdminRole(identity.role),
      canPropose: true,
    });
  } catch (err) {
    const res = identityErrorResponse(err) ?? unavailableResponse(err);
    if (res) return res;
    throw err;
  }
}

export async function PUT(req: NextRequest) {
  try {
    const identity = await getIdentity(req);
    requireAdmin(identity);

    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }

    if (body.clearPending === true) {
      const policy = await clearPendingProposal();
      await recordAudit(identity, "security_policy.clear_pending");
      return Response.json({ ...policy, canEdit: true });
    }

    const piiSensitivity = parsePiiSensitivityTier(body.piiSensitivity);
    if (!piiSensitivity) {
      return Response.json({ error: "Invalid piiSensitivity" }, { status: 422 });
    }

    const termsRaw = body.safeTerms !== undefined ? normalizeSafeTermsInput(body.safeTerms) : null;
    if (termsRaw && "error" in termsRaw) {
      return Response.json({ error: termsRaw.error }, { status: 422 });
    }

    const result = await applySecurityPolicy({
      actorUserId: identity.userId,
      piiSensitivity,
      // Only what was sent: terms left out of the request stay as saved.
      safeTerms: termsRaw ?? undefined,
    });
    await recordAudit(identity, "security_policy.apply", { detail: `sensitivity=${piiSensitivity}` });
    return Response.json({
      ...result.policy,
      canEdit: true,
    });
  } catch (err) {
    const res = identityErrorResponse(err) ?? unavailableResponse(err);
    if (res) return res;
    throw err;
  }
}

/** Member (or Admin) proposes a policy change; Admin must accept via PUT. */
export async function POST(req: NextRequest) {
  try {
    const identity = await getIdentity(req);
    let body: Record<string, unknown>;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const piiSensitivity = parsePiiSensitivityTier(body.piiSensitivity);
    if (!piiSensitivity) {
      return Response.json({ error: "Invalid piiSensitivity" }, { status: 422 });
    }
    const termsRaw =
      body.safeTerms !== undefined ? normalizeSafeTermsInput(body.safeTerms) : undefined;
    if (termsRaw && "error" in termsRaw) {
      return Response.json({ error: termsRaw.error }, { status: 422 });
    }

    const policy = await proposeSecurityPolicy({
      actorUserId: identity.userId,
      piiSensitivity,
      safeTerms: Array.isArray(termsRaw) ? termsRaw : undefined,
      note: typeof body.note === "string" ? body.note : undefined,
    });
    return Response.json({
      ...policy,
      role: identity.role,
      canEdit: isAdminRole(identity.role),
    });
  } catch (err) {
    const res = identityErrorResponse(err) ?? unavailableResponse(err);
    if (res) return res;
    throw err;
  }
}
