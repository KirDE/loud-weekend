-- Initial activation uses insertion time, never an older transaction-start time.
-- Preserve the latest known effective state for pre-existing subscriptions.
ALTER TABLE "NotificationPreference"
  ADD COLUMN "activatedAt" TIMESTAMP(6) NOT NULL DEFAULT timezone('UTC', clock_timestamp());
UPDATE "NotificationPreference" SET "activatedAt" = "updatedAt";
ALTER TABLE "ArtistWatch"
  ADD COLUMN "activatedAt" TIMESTAMP(6) NOT NULL DEFAULT timezone('UTC', clock_timestamp());
UPDATE "ArtistWatch" SET "activatedAt" = "updatedAt";

-- Enforce activation transitions for every writer, including concurrent API upserts.
-- Use the statement's actual clock, not a transaction-start timestamp from before publication.
CREATE FUNCTION notification_activation_time() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.enabled AND NOT OLD.enabled THEN
    NEW."activatedAt" = timezone('UTC', clock_timestamp());
  ELSE
    NEW."activatedAt" = OLD."activatedAt";
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER notification_preference_activation BEFORE UPDATE ON "NotificationPreference"
  FOR EACH ROW EXECUTE FUNCTION notification_activation_time();
CREATE TRIGGER artist_watch_activation BEFORE UPDATE ON "ArtistWatch"
  FOR EACH ROW EXECUTE FUNCTION notification_activation_time();

-- Fan-out and delayed outbox cutoffs share the same insertion clock as opt-ins.
ALTER TABLE "NotificationEvent"
  ALTER COLUMN "createdAt" SET DEFAULT timezone('UTC', clock_timestamp());
ALTER TABLE "IngestionNotificationOutbox"
  ALTER COLUMN "createdAt" SET DEFAULT timezone('UTC', clock_timestamp());

-- Keep PostgreSQL microseconds for cutoff ordering; comparisons never round-trip through JS Date.
ALTER TABLE "NotificationEvent" ALTER COLUMN "createdAt" TYPE TIMESTAMP(6);
ALTER TABLE "IngestionNotificationOutbox" ALTER COLUMN "createdAt" TYPE TIMESTAMP(6);
