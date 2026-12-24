import { NextResponse } from "next/server";
import { currentAdmin } from "@/lib/admin-access";
import { adminFailure, readAdminBody } from "@/lib/admin-responses";
import { adminSnapshot, resourceRevision, saveDraft } from "@/lib/admin-store";
import { error } from "@/lib/api";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function GET(request: Request) {
  const admin = await currentAdmin();
  if (!admin) return error("Forbidden", 403);
  const { searchParams } = new URL(request.url);
  const resourceKind = searchParams.get("resourceKind");
  const resourceKey = searchParams.get("resourceKey");
  if (resourceKind === null && resourceKey === null)
    return NextResponse.json(await adminSnapshot());
  const revision = await resourceRevision(resourceKind ?? "", resourceKey ?? "");
  return revision === null ? error("Invalid resource") : NextResponse.json({ revision });
}
export async function POST(request: Request) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const admin = await currentAdmin();
  if (!admin) return error("Forbidden", 403);
  try {
    return NextResponse.json(await saveDraft(await readAdminBody(request), admin), { status: 201 });
  } catch (cause) {
    return adminFailure(cause, "draft.save");
  }
}
