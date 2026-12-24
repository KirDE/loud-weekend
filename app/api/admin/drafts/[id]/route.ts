import { NextResponse } from "next/server";
import { currentAdmin } from "@/lib/admin-access";
import { adminFailure, readAdminBody } from "@/lib/admin-responses";
import { deleteDraft, updateDraft } from "@/lib/admin-store";
import { error } from "@/lib/api";
import { rejectUntrustedOrigin } from "@/lib/request-origin";

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const admin = await currentAdmin();
  if (!admin) return error("Forbidden", 403);
  try {
    return NextResponse.json(
      await updateDraft((await params).id, (await readAdminBody(request))?.values, admin),
    );
  } catch (cause) {
    return adminFailure(cause, "draft.update");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const originError = rejectUntrustedOrigin(request);
  if (originError) return originError;
  const admin = await currentAdmin();
  if (!admin) return error("Forbidden", 403);
  try {
    return NextResponse.json(await deleteDraft((await params).id, admin));
  } catch (cause) {
    return adminFailure(cause, "draft.delete");
  }
}
