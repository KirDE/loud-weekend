import type { AdminAuditEntry } from "@prisma/client";

export type ReviewChange = {
  id: string;
  festival: string;
  field: string;
  current: string;
  detected: string;
  source: string;
  confidence: number;
  status: "pending" | "approved" | "rejected" | "conflict";
  conflict?: boolean;
  removal?: { acts: string[]; noticeUrl: string };
};

export type ParserRun = {
  festival: string;
  source: string;
  status: "healthy" | "warning" | "failed" | "running";
  lastRun: string;
  durationMs: number;
  extracted: number;
  message: string | null;
  log: unknown;
};

export type AuditEntry = {
  id: string;
  at: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
};

/** Some writers, such as the operator script, fill `target` and `detail` instead of the key and metadata. */
export function auditEntryView(item: AdminAuditEntry): AuditEntry {
  return {
    id: item.id,
    at: item.createdAt.toISOString(),
    actor: item.actorLabel,
    action: item.action,
    target: item.resourceKey ?? item.target ?? "system",
    detail: JSON.stringify(item.metadata ?? item.detail ?? {}),
  };
}
