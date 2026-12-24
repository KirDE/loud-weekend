-- Members who joined before this change keep NULL here and are shown with a number.
ALTER TABLE "GroupTripInvite" ADD COLUMN "memberName" VARCHAR(40);

-- Deleting an account now also deletes its accepted invitations, and the name with them.
ALTER TABLE "GroupTripInvite" DROP CONSTRAINT "GroupTripInvite_claimedById_fkey";
ALTER TABLE "GroupTripInvite" ADD CONSTRAINT "GroupTripInvite_claimedById_fkey"
  FOREIGN KEY ("claimedById") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
