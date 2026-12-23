import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  programRepairMaxPages,
  programRepairSourceLimit,
  textSha256,
} from "./program-repair-command.mjs";
import { readReviewText } from "./recipe-review-io.mjs";

const caseRoot = "/var/lib/loud-weekend-program-repair";
const originals = ["program.js", "healthy.html", "failed.html"];
const linkedOriginals = ["healthy-linked.txt", "failed-linked.txt"];
const requiredHtmlOriginals = ["healthy-child.html", "failed-child.html"];
const pageIndexFile = "page-index.json";
const extraFilename = (sample, index) => sample + "-" + (index + 1) + ".txt";
const chainOriginals = [
  "healthy-first.html",
  "healthy-terminal.html",
  "failed-first.html",
  "failed-terminal.html",
];

async function privateDirectory(path, allowCreate) {
  if (allowCreate)
    await mkdir(path, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error("Untrusted program repair directory");
}

async function caseDirectory(root, eventId, allowCreate) {
  if (!/^[a-f0-9]{64}$/u.test(eventId)) throw new Error("Invalid repair event ID");
  await privateDirectory(root, false);
  const directory = join(root, eventId);
  await privateDirectory(directory, allowCreate);
  return directory;
}

async function replaceArtifact(directory, name, text) {
  const temporary = join(directory, randomUUID());
  try {
    await writeFile(temporary, text, { flag: "wx", mode: 0o600 });
    await rename(temporary, join(directory, name));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function saveRepairCase(result, root = caseRoot) {
  const { eventId, program, verification, healthy, failed, ...proof } = result;
  const directory = await caseDirectory(root, eventId, true);
  const contents = [program.text, healthy.text, failed.text];
  const originalsToWrite = [...originals];
  if (verification) {
    originalsToWrite.push("verification.js");
    contents.push(verification.text);
  }
  const extraDocuments = [healthy, failed].flatMap((capture, group) =>
    (capture.extraDocuments ?? []).map(({ text, ...part }, index) => {
      const sample = group ? "failed" : "healthy";
      if (part.absent) return { sample, ...part };
      const file = extraFilename(sample, index);
      originalsToWrite.push(file);
      contents.push(text);
      return { sample, file, ...part };
    }),
  );
  if (healthy.linkedText) {
    originalsToWrite.push(...linkedOriginals);
    contents.push(healthy.linkedText.text, failed.linkedText.text);
  }
  if (healthy.requiredHtml) {
    originalsToWrite.push(...requiredHtmlOriginals);
    contents.push(healthy.requiredHtml.text, failed.requiredHtml.text);
  }
  const chain = healthy.chainedHtml ? [...healthy.chainedHtml, ...failed.chainedHtml] : [];
  if (chain.length) {
    originalsToWrite.push(...chainOriginals);
    contents.push(...chain.map(({ text }) => text));
  }
  await Promise.all(
    originalsToWrite.map((name, position) => replaceArtifact(directory, name, contents[position])),
  );
  let pageIndex;
  if (proof.pageSequence) {
    const sample = (name, entry) => ({
      sequenceSha256: entry.sequenceSha256,
      documents: [
        {
          role: "entry",
          file: name + ".html",
          format: "html",
          url: proof.sourceUrl,
          observedAt: entry.observedAt,
          sha256: entry.sha256,
        },
        ...extraDocuments.filter((item) => item.sample === name),
      ],
    });
    const index = JSON.stringify(
      { healthy: sample("healthy", healthy), failed: sample("failed", failed) },
      null,
      2,
    );
    await replaceArtifact(directory, pageIndexFile, index);
    pageIndex = { file: pageIndexFile, sha256: textSha256(index) };
  }
  return {
    ...proof,
    eventId,
    directory,
    programSha256: program.sha256,
    ...(verification && { verificationSha256: verification.sha256 }),
    healthyDocumentSha256: healthy.sha256,
    failedDocumentSha256: failed.sha256,
    ...(pageIndex ? { pageIndex } : extraDocuments.length && { extraDocuments }),
    ...(healthy.linkedText && {
      healthyLinkedTextSha256: healthy.linkedText.sha256,
      failedLinkedTextSha256: failed.linkedText.sha256,
    }),
    ...(healthy.requiredHtml && {
      childRole: healthy.requiredHtml.role,
      healthyChildSha256: healthy.requiredHtml.sha256,
      failedChildSha256: failed.requiredHtml.sha256,
      ...(proof.status === "readyFollow" && {
        childDocuments: [healthy.requiredHtml, failed.requiredHtml].map(
          ({ role, url, observedAt, sha256 }, index) => ({
            file: requiredHtmlOriginals[index],
            role,
            url,
            observedAt,
            sha256,
          }),
        ),
      }),
    }),
    ...(chain.length && {
      chainDocuments: chain.map(({ role, url, observedAt, sha256 }, index) => ({
        file: chainOriginals[index],
        role,
        url,
        observedAt,
        sha256,
      })),
    }),
  };
}

const revisionFile = (index, format) => "page-" + index + "." + format;

/** Save one observation with the recipe that produced it. Replacements use the repair file names. */
export async function saveRevisionCase(result, root = caseRoot) {
  const { program, verification, observation, documents, ...proof } = result;
  const directory = await caseDirectory(root, proof.eventId, true);
  const pages = documents.map(({ text, ...page }, index) => ({
    file: revisionFile(index, page.format),
    page,
    text,
  }));
  await Promise.all([
    replaceArtifact(directory, "program.js", program.text),
    ...(verification ? [replaceArtifact(directory, "verification.js", verification.text)] : []),
    replaceArtifact(directory, "observation.json", observation.text),
    ...pages.map(({ file, text }) => replaceArtifact(directory, file, text)),
  ]);
  return {
    ...proof,
    directory,
    files: ["program.js", ...(verification ? ["verification.js"] : []), "observation.json"],
    documents: pages.map(({ file, page }) => ({ file, ...page })),
  };
}

export async function removeRepairOriginals(eventId, root = caseRoot) {
  const directory = await caseDirectory(root, eventId, false);
  await Promise.all(
    [
      ...originals,
      "verification.js",
      ...linkedOriginals,
      ...requiredHtmlOriginals,
      ...chainOriginals,
      pageIndexFile,
      ...["healthy", "failed"].flatMap((sample) =>
        Array.from({ length: programRepairMaxPages - 1 }, (_, index) =>
          extraFilename(sample, index),
        ),
      ),
    ].map((name) => rm(join(directory, name), { force: true })),
  );
}

export async function readRepairReplacement(eventId, root = caseRoot, verifier = false) {
  const directory = await caseDirectory(root, eventId, false);
  const input = await open(
    join(directory, verifier ? "replacement-verification.js" : "replacement.js"),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const info = await input.stat();
    if (
      !info.isFile() ||
      info.uid !== process.getuid() ||
      info.mode & 0o022 ||
      info.size > programRepairSourceLimit
    )
      throw new Error("Untrusted program repair file");
    const stream = input.createReadStream({ autoClose: false, end: programRepairSourceLimit });
    return await readReviewText(stream, programRepairSourceLimit);
  } finally {
    await input.close();
  }
}
