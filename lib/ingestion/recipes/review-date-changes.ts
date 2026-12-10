type DateField = "startDate" | "endDate";
type DateInterval = Record<DateField, string | null>;
type ObservedInterval = Record<DateField, string>;

export type ReviewedDateChange = {
  field: DateField;
  kind: "date_changed";
  before?: string;
  after: string;
  reviewRequired: boolean;
  evidence: { url: string; observedAt: string; excerpt: string };
};

export function requiresKnownDateCorrection(pinned: DateInterval, observed: ObservedInterval) {
  return (["startDate", "endDate"] as const).some(
    (field) => pinned[field] !== null && pinned[field] !== observed[field],
  );
}

export function projectReviewedDateChanges(
  pinned: DateInterval,
  observed: ObservedInterval,
  evidence: ReviewedDateChange["evidence"],
): ReviewedDateChange[] {
  return (["startDate", "endDate"] as const).flatMap((field) => {
    const before = pinned[field];
    const after = observed[field];
    return before === after
      ? []
      : [
          {
            field,
            kind: "date_changed",
            ...(before !== null && { before }),
            after,
            reviewRequired: before !== null,
            evidence,
          },
        ];
  });
}
