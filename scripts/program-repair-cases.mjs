import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { programRepairSourceLimit } from "./program-repair-command.mjs";
import { readReviewText } from "./recipe-review-io.mjs";

const caseRoot = "/var/lib/loud-weekend-program-repair";
const originals = ["program.js", "healthy.html", "failed.html"];
const linkedOriginals = ["healthy-linked.txt", "failed-linked.txt"];
const requiredHtmlOriginals = ["healthy-child.html", "failed-child.html"];
const extraOriginals = ["healthy-1.txt", "healthy-2.txt", "failed-1.txt", "failed-2.txt"];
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
  const { eventId, program, healthy, failed, ...proof } = result;
  const directory = await caseDirectory(root, eventId, true);
  const contents = [program.text, healthy.text, failed.text];
  const originalsToWrite = [...originals];
  const extraDocuments = [healthy, failed].flatMap((capture, group) =>
    (capture.extraDocuments ?? []).map(({ text, ...part }, index) => {
      const sample = group ? "failed" : "healthy";
      if (part.absent) return { sample, ...part };
      const file = extraOriginals[group * 2 + index];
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
  return {
    ...proof,
    eventId,
    directory,
    programSha256: program.sha256,
    healthyDocumentSha256: healthy.sha256,
    failedDocumentSha256: failed.sha256,
    ...(extraDocuments.length && { extraDocuments }),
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

export async function removeRepairOriginals(eventId, root = caseRoot) {
  const directory = await caseDirectory(root, eventId, false);
  await Promise.all(
    [
      ...originals,
      ...linkedOriginals,
      ...requiredHtmlOriginals,
      ...chainOriginals,
      ...extraOriginals,
    ].map((name) => rm(join(directory, name), { force: true })),
  );
}

export async function readRepairReplacement(eventId, root = caseRoot) {
  const directory = await caseDirectory(root, eventId, false);
  const input = await open(
    join(directory, "replacement.js"),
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
