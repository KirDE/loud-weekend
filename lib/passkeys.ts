import { cookies } from "next/headers";
import { z } from "zod";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { COSEALG, isoBase64URL } from "@simplewebauthn/server/helpers";
import { decrypt, encrypt } from "@/lib/secrets";
import { listValues } from "@/lib/database-values";

const CEREMONY_COOKIE = "festival_radar_passkey_ceremony";
const CEREMONY_PATH = "/api/auth/passkey";
const CEREMONY_SECONDS = 5 * 60;
const PASSKEY_ALGORITHMS: number[] = [COSEALG.ES256, COSEALG.EdDSA, COSEALG.RS256];

const ceremonySchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("registration"),
    challenge: z.string().min(16).max(512),
    email: z.email(),
    userId: z.string().min(16).max(512),
    expiresAt: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("addition"),
    challenge: z.string().min(16).max(512),
    sessionId: z.string(),
    userId: z.string().min(16).max(512),
    expiresAt: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal("authentication"),
    challenge: z.string().min(16).max(512),
    expiresAt: z.number().int().positive(),
  }),
]);

export type PasskeyCeremony = z.infer<typeof ceremonySchema>;
type PendingPasskeyCeremony = PasskeyCeremony extends infer Ceremony
  ? Ceremony extends PasskeyCeremony
    ? Omit<Ceremony, "expiresAt">
    : never
  : never;

export function passkeyConfig() {
  if (!process.env.APP_URL) throw new Error("APP_URL is required for passkey authentication");
  const appUrl = new URL(process.env.APP_URL);
  const local =
    appUrl.hostname === "localhost" ||
    appUrl.hostname === "127.0.0.1" ||
    appUrl.hostname === "[::1]";
  if (appUrl.protocol !== "https:" && !(local && appUrl.protocol === "http:")) {
    throw new Error("Passkey authentication requires HTTPS");
  }
  return { origin: appUrl.origin, rpID: appUrl.hostname, rpName: "Loud Weekend" };
}

export async function setPasskeyCeremony(ceremony: PendingPasskeyCeremony) {
  const expiresAt = Date.now() + CEREMONY_SECONDS * 1000;
  (await cookies()).set(CEREMONY_COOKIE, encrypt(JSON.stringify({ ...ceremony, expiresAt })), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "strict",
    path: CEREMONY_PATH,
    maxAge: CEREMONY_SECONDS,
    priority: "high",
  });
}

export async function consumePasskeyCeremony<T extends PasskeyCeremony["kind"]>(kind: T) {
  const jar = await cookies();
  const value = jar.get(CEREMONY_COOKIE)?.value;
  jar.delete({ name: CEREMONY_COOKIE, path: CEREMONY_PATH });
  if (!value) return null;
  try {
    const parsed = ceremonySchema.safeParse(JSON.parse(decrypt(value)));
    if (!parsed.success || parsed.data.kind !== kind || parsed.data.expiresAt <= Date.now())
      return null;
    return parsed.data as Extract<PasskeyCeremony, { kind: T }>;
  } catch {
    return null;
  }
}

export const registrationResponse = z
  .object({ id: z.string().min(1).max(2048) })
  .passthrough()
  .transform((response) => response as unknown as RegistrationResponseJSON);

/** The passkeys of one account share a user handle, and one device never holds two of them. */
export async function passkeyRegistrationOptions(
  email: string,
  existing: {
    id: string;
    userHandle: string;
    transports: readonly (string | null)[] | null;
  }[] = [],
) {
  const { rpID, rpName } = passkeyConfig();
  return generateRegistrationOptions({
    rpID,
    rpName,
    userName: email,
    userDisplayName: email,
    ...(existing[0] && { userID: isoBase64URL.toBuffer(existing[0].userHandle) }),
    excludeCredentials: existing.map(({ id, transports }) => ({
      id,
      transports: listValues(transports),
    })),
    attestationType: "none",
    authenticatorSelection: {
      residentKey: "required",
      requireResidentKey: true,
      userVerification: "required",
    },
    supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
    timeout: 60_000,
  });
}

/** Returns the passkey as it is stored, or null when the response does not fit the ceremony. */
export async function verifyNewPasskey(
  response: RegistrationResponseJSON,
  ceremony: { challenge: string; userId: string },
) {
  const { origin, rpID } = passkeyConfig();
  const verification = await verifyRegistrationResponse({
    response,
    expectedChallenge: ceremony.challenge,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    supportedAlgorithmIDs: PASSKEY_ALGORITHMS,
  });
  if (!verification.verified) return null;
  const { credential, credentialBackedUp, credentialDeviceType } = verification.registrationInfo;
  return {
    id: credential.id,
    userHandle: ceremony.userId,
    publicKey: Buffer.from(credential.publicKey),
    counter: BigInt(credential.counter),
    transports: credential.transports ?? response.response.transports ?? [],
    deviceType: credentialDeviceType,
    backedUp: credentialBackedUp,
  };
}
