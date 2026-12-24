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
