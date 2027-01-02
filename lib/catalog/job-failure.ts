const ownFailures = [
  "DATABASE_URL is required to connect",
  "connection_limit must be positive",
  "Invalid database parameter: connection_limit",
  "Invalid database parameter: connect_timeout",
  "Invalid database parameter: pool_timeout",
  "Operational task already running",
  "Operational state lease lost",
  "invalid_persisted_evidence",
  "Enrichment state exceeds publication byte bound",
  "Enrichment evidence exceeds structural bound",
  "Enrichment evidence exceeds string bound",
  "Enrichment evidence exceeds array bound",
  "Enrichment evidence exceeds object bound",
  "Enrichment result exceeds publication bound",
  "Unsafe enrichment evidence",
  "imported_evidence_integrity_mismatch",
  "wikidata_empty",
  "wikidata_unavailable",
];
const refusedBySource = /^wikidata_http_\d{3}$/;

/** Driver and network messages can contain connection details: log only their type and codes. */
export function jobFailureReason(error: any): string {
  if (ownFailures.includes(error?.message) || refusedBySource.test(error?.message))
    return error.message;
  const cause = error?.meta?.driverAdapterError?.cause;
  return [error?.name, error?.code, error?.cause?.code, cause?.kind, cause?.originalCode]
    .filter((part) => /^\w+$/.test(part ?? ""))
    .join(" ");
}
