import { createHash } from "node:crypto";

export const submissionDigest = (value: string) => createHash("sha256").update(value).digest("hex");

/** A festival name, an edition year and an official host have one submission, whoever sends it. */
export const submissionFingerprint = (name: string, editionYear: number, officialUrl: string) =>
  submissionDigest(
    `${name.toLocaleLowerCase("en")}|${editionYear}|` +
      new URL(officialUrl).hostname.replace(/^www\./, ""),
  );
