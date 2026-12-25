import { z } from "zod";
import type { AdminChange, Prisma } from "@prisma/client";
import { CanonicalReviewConflict, catalogueConflict, invalidValues } from "../admin-request-error";
import { linkNetwork } from "../artist-links";
import { artistAliasIndex } from "./artist-aliases";

const officialSite = { label: "Official site", source: "official" } as const;

function nameValue(value: unknown) {
  if (typeof value !== "string") throw invalidValues("A canonical artist name is required");
  const name = value.trim().normalize("NFC");
  if (!name || name.length > 160 || /[\p{Cc}]/u.test(name))
    throw invalidValues("Invalid canonical artist name");
  return name;
}

function urlValue(value: unknown) {
  let url: URL;
  try {
    if (typeof value !== "string" || value.length > 2048 || /[\p{Cc}]/u.test(value))
      throw new Error();
    url = new URL(value);
  } catch {
    throw invalidValues("An HTTPS official site is required");
  }
  if (url.protocol !== "https:" || url.username || url.password)
    throw invalidValues("An HTTPS official site is required");
  return url.href;
}

async function readArtist(tx: Prisma.TransactionClient, slug: string) {
  return tx.artist.findUnique({
    where: { slug },
    include: { links: { orderBy: { position: "asc" } } },
  });
}

type Artist = NonNullable<Awaited<ReturnType<typeof readArtist>>>;

function readSite(artist: Artist) {
  const rows = artist.links.filter(
    ({ label, source }) => label === officialSite.label && source === officialSite.source,
  );
  if (rows.length > 1)
    throw catalogueConflict("Multiple official artist sites require separate reconciliation");
  return rows[0];
}

// An unconfirmed address from MusicBrainz is what an editor confirms here, not another link.
const unconfirmed = { source: "musicbrainz", verified: false } as const;

function hasConflictingLink(artist: Artist, url: string, officialLinkId?: string) {
  return artist.links.some(
    (link) =>
      link.url === url &&
      link.id !== officialLinkId &&
      (link.source !== unconfirmed.source || link.verified),
  );
}

const conflictingLinkMessage = "This URL already belongs to a different artist link";

const observation = {
  sourceUrl: z.string().max(2048),
  observedAt: z.string().datetime({ offset: true }),
};
const linkProof = z.strictObject({ url: z.string().max(2048), ...observation });
const biographyProof = z.strictObject({
  text: z
    .string()
    .trim()
    .min(1)
    .max(1200)
    .refine((text) => !/[\p{Cc}]/u.test(text)),
  ...observation,
});

function parseProof<T>(schema: z.ZodType<T>, value: unknown) {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw invalidValues("Supply the text or link with its source URL and time");
  return parsed.data;
}

function officialObservation(artist: Artist, proof: { sourceUrl: string; observedAt: string }) {
  const site = readSite(artist);
  const evidence = new URL(urlValue(proof.sourceUrl));
  if (
    !site?.verified ||
    site.withdrawnReason ||
    evidence.origin !== new URL(urlValue(site.url)).origin ||
    evidence.search ||
    evidence.hash
  ) {
    throw invalidValues("Use a public source on the verified artist site");
  }
  const observedAt = new Date(proof.observedAt);
  if (observedAt.getTime() > Date.now()) throw invalidValues("Observation cannot be in the future");
  return { site, sourceUrl: evidence.href, observedAt: observedAt.toISOString() };
}

async function reviewBiography(tx: Prisma.TransactionClient, artist: Artist, value: unknown) {
  const { text, ...observation } = parseProof(biographyProof, value);
  if (artist.identityState === "AMBIGUOUS")
    throw catalogueConflict("Resolve the artist identity before reviewing a biography");
  const { site, sourceUrl, observedAt } = officialObservation(artist, observation);
  const previous = await tx.artistProvenance.findFirst({
    where: { artistId: artist.id, field: "biography" },
    orderBy: [{ checkedAt: "desc" }, { position: "desc" }, { id: "desc" }],
    select: { id: true, checkedAt: true, url: true, source: true },
  });
  const unchanged =
    artist.biography === text &&
    previous?.url === sourceUrl &&
    previous.source === "official" &&
    previous.checkedAt.toISOString() === observedAt;
  if (previous && observedAt <= previous.checkedAt.toISOString() && !unchanged) {
    throw invalidValues("A revised biography needs a newer source observation");
  }
  return {
    before: {
      text: artist.biography,
      siteId: site.id,
      siteUrl: site.url,
      proofId: previous?.id ?? null,
    },
    proof: { text, sourceUrl, observedAt },
    unchanged,
  };
}

async function appendOfficialProof(
  tx: Prisma.TransactionClient,
  artistId: string,
  field: string,
  url: string,
  checkedAt: Date,
) {
  const previous = await tx.artistProvenance.findFirst({
    where: { artistId },
    orderBy: { position: "desc" },
    select: { position: true },
  });
  await tx.artistProvenance.create({
    data: {
      artistId,
      field,
      source: "official",
      url,
      checkedAt,
      position: (previous?.position ?? -1) + 1,
    },
  });
}

function reviewSocialLink(artist: Artist, value: unknown) {
  const proof = parseProof(linkProof, value);
  const candidate = artist.links.find(({ url }) => url === proof.url);
  if (!candidate || candidate.label !== "Social profile" || candidate.source !== "musicbrainz") {
    throw invalidValues("Choose an existing provider-discovered social profile for this artist");
  }
  const url = new URL(urlValue(candidate.url));
  const { site, sourceUrl, observedAt } = officialObservation(artist, proof);
  if (
    !linkNetwork(url.href) ||
    url.port ||
    url.pathname === "/" ||
    url.search ||
    url.hash ||
    sourceUrl === url.href
  ) {
    throw invalidValues(
      "Use a supported social profile and a public source on the verified artist site",
    );
  }
  return { candidate, site, proof: { ...proof, sourceUrl, observedAt } };
}

async function nameBelongsToAnotherArtist(
  tx: Prisma.TransactionClient,
  artist: Artist,
  name: string,
) {
  const identities = await tx.artist.findMany({
    select: { id: true, slug: true, name: true, aliases: true },
  });
  return artistAliasIndex(identities, { orthography: true })(name).some(
    ({ id }) => id !== artist.id,
  );
}

export async function prepareArtistDraft(
  tx: Prisma.TransactionClient,
  slug: string,
  values: Record<string, unknown>,
) {
  const artist = await readArtist(tx, slug);
  if (!artist) throw invalidValues("Select an existing artist by its canonical slug");
  const changes = [];
  for (const [field, value] of Object.entries(values)) {
    switch (field) {
      case "canonicalName": {
        const name = nameValue(value);
        if (name !== artist.name && (await nameBelongsToAnotherArtist(tx, artist, name)))
          throw catalogueConflict("The name belongs to another artist identity");
        changes.push({ field, beforeValue: artist.name, afterValue: name });
        break;
      }
      case "officialUrl": {
        const existing = readSite(artist);
        const url = urlValue(value);
        if (hasConflictingLink(artist, url, existing?.id))
          throw catalogueConflict(conflictingLinkMessage);
        changes.push({ field, beforeValue: existing?.url ?? null, afterValue: url });
        break;
      }
      case "biography": {
        const { before, proof } = await reviewBiography(tx, artist, value);
        changes.push({ field, beforeValue: before, afterValue: proof });
        break;
      }
      case "socialProfile": {
        const { candidate, site, proof } = reviewSocialLink(artist, value);
        changes.push({
          field,
          beforeValue: {
            id: candidate.id,
            verified: candidate.verified,
            siteId: site.id,
            siteUrl: site.url,
          },
          afterValue: proof,
        });
        break;
      }
      default:
        throw invalidValues("Unsupported artist field");
    }
  }
  return { artistId: artist.id, changes };
}

export async function publishAdminArtistChange(tx: Prisma.TransactionClient, change: AdminChange) {
  const evidence = change.sourceEvidence as { kind?: string; artistId?: string } | null;
  if (evidence?.kind !== "artist-draft" || typeof evidence.artistId !== "string")
    throw catalogueConflict("Resubmit this artist edit using the canonical artist editor");
  const artist = await readArtist(tx, change.resourceKey);
  if (artist?.id !== evidence.artistId)
    throw new CanonicalReviewConflict("The reviewed artist identity has changed");

  switch (change.field) {
    case "canonicalName": {
      const name = nameValue(change.afterValue);
      if (artist.name === name) return "unchanged";
      if (artist.name !== change.beforeValue)
        throw new CanonicalReviewConflict(
          "The canonical artist name changed after review was queued",
        );
      if (await nameBelongsToAnotherArtist(tx, artist, name))
        throw new CanonicalReviewConflict(
          "The reviewed name now belongs to another artist identity",
        );
      const aliases = artist.aliases.includes(artist.name)
        ? artist.aliases
        : [...artist.aliases, artist.name];
      await tx.artist.update({ where: { id: artist.id }, data: { name, aliases } });
      return "published";
    }
    case "officialUrl": {
      const url = urlValue(change.afterValue);
      const existing = readSite(artist);
      if (existing?.url === url && existing.verified) return "unchanged";
      if ((existing?.url ?? null) !== change.beforeValue)
        throw new CanonicalReviewConflict(
          "The official artist site changed after review was queued",
        );
      // A reviewed official site must not overwrite an independent provider link.
      if (hasConflictingLink(artist, url, existing?.id))
        throw new CanonicalReviewConflict(conflictingLinkMessage);
      await tx.artistLink.deleteMany({ where: { artistId: artist.id, url, ...unconfirmed } });
      if (existing) {
        await tx.artistLink.update({
          where: { id: existing.id },
          data: { url, verified: true, automatic: false, withdrawnReason: null },
        });
      } else {
        const position = (artist.links.at(-1)?.position ?? -1) + 1;
        await tx.artistLink.create({
          data: { artistId: artist.id, url, ...officialSite, verified: true, position },
        });
      }
      await appendOfficialProof(tx, artist.id, "officialUrl", url, new Date());
      return "published";
    }
    case "biography": {
      const { before, proof, unchanged } = await reviewBiography(tx, artist, change.afterValue);
      const expected = change.beforeValue as Partial<typeof before> | null;
      if (
        expected?.text !== before.text ||
        expected.siteId !== before.siteId ||
        expected.siteUrl !== before.siteUrl ||
        expected.proofId !== before.proofId
      ) {
        throw catalogueConflict("The biography or official source changed after review was queued");
      }
      if (unchanged) return "unchanged";
      await tx.artist.update({ where: { id: artist.id }, data: { biography: proof.text } });
      await appendOfficialProof(
        tx,
        artist.id,
        "biography",
        proof.sourceUrl,
        new Date(proof.observedAt),
      );
      return "published";
    }
    case "socialProfile": {
      const { candidate, site, proof } = reviewSocialLink(artist, change.afterValue);
      const before = change.beforeValue as {
        id?: string;
        verified?: boolean;
        siteId?: string;
        siteUrl?: string;
      } | null;
      if (before?.id !== candidate.id || before.siteId !== site.id || before.siteUrl !== site.url) {
        throw catalogueConflict("Artist link or official source changed after review was queued");
      }
      if (candidate.verified) return "unchanged";
      if (before.verified !== candidate.verified)
        throw catalogueConflict("Artist link changed after review was queued");
      await tx.artistLink.update({ where: { id: candidate.id }, data: { verified: true } });
      await appendOfficialProof(
        tx,
        artist.id,
        "links",
        proof.sourceUrl,
        new Date(proof.observedAt),
      );
      return "published";
    }
    default:
      throw invalidValues("Unsupported artist field");
  }
}
