const groupTrip =
  "Group-trip data belongs to a shared trip. The download page says that it is missing.";
const editorial =
  "Editorial record of work on the catalogue, not product data of the account holder.";

/** Relations of `User` that the account data export leaves out, each with its reason. */
export const accountExportExclusions = {
  sessions: "Sign-in secret: digests of session tokens that authenticate the account.",
  ownedTrips: groupTrip,
  tripAccess: groupTrip,
  tripVotes: groupTrip,
  tripComments: groupTrip,
  adminDrafts: editorial,
  adminDecisions: editorial,
  adminRuns: editorial,
  adminAuditEntries: editorial,
  reviewedSubmissions: editorial,
  submissionAuditEntries: editorial,
  emailVerificationTokens:
    "Sign-in secret: digests of short-lived tokens. The file has the verification date instead.",
  telegramConnectCode:
    "Connection secret: the digest of a code that is valid for ten minutes. The connected chat is exported.",
  lifecycleDecisions: editorial,
  ticketOfferDecisions: editorial,
};
