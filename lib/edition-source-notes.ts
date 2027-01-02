import type { EditionProvenance } from "./domain/edition.ts";

/** Newest published change of one field; `url` only when a public source page supports it. */
export type FieldChange = Readonly<{
  field: string;
  checkedAt: string;
  url?: string;
  /** No observation of a source is recorded, so `checkedAt` is only the time of the publication. */
  publishedOnly?: true;
}>;
type SourceEntry = FieldChange & { readonly note?: string };

// A note about both dates or the whole roster is outdated as soon as one part changes.
const relatedFields = new Map([
  ["dates", ["startDate", "endDate"]],
  ["startDate", ["dates"]],
  ["endDate", ["dates"]],
  ["completeness", ["lineup", "headliners"]],
  ["finalLineup", ["lineup", "headliners"]],
]);

/** List standing evidence first, then the notes that a newer observation has replaced. */
export function editionSourceNotes(
  notes: readonly EditionProvenance[],
  changes: readonly FieldChange[],
) {
  const time = ({ checkedAt }: FieldChange) => Date.parse(checkedAt);
  const outdated = (entry: FieldChange) => {
    const fields = [entry.field, ...(relatedFields.get(entry.field) ?? [])];
    return [...notes, ...changes].some(
      (other) => fields.includes(other.field) && time(other) > time(entry),
    );
  };
  const noted = (change: FieldChange) =>
    notes.some((note) => note.field === change.field && time(note) === time(change));
  // Both dates usually come from one page at one time; name that source once.
  const repeated = (entry: SourceEntry, entries: readonly SourceEntry[]) =>
    entry.field === "endDate" &&
    entries.some(
      (other) =>
        other.field === "startDate" &&
        other.url === entry.url &&
        other.checkedAt === entry.checkedAt &&
        other.note === entry.note,
    );
  const once = (entries: EditionProvenance[]) =>
    entries.filter((entry) => !repeated(entry, entries));
  const published = changes.flatMap((change) => {
    const { field, checkedAt, url } = change;
    return url && !outdated(change) && !noted(change) && !repeated(change, changes)
      ? [{ field, checkedAt, url, note: "" }]
      : [];
  });
  const standing = [...published, ...once(notes.filter((note) => !outdated(note)))];
  return [
    ...standing.map((note) => ({ ...note, earlier: false })),
    ...once(notes.filter(outdated)).map((note) => ({ ...note, earlier: true })),
  ];
}
