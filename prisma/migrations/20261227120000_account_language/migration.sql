-- NULL: the account has no language setting, and the browser decides.
ALTER TABLE "User" ADD COLUMN "language" TEXT
  CONSTRAINT "User_language_check" CHECK ("language" IN ('en', 'de', 'ru'));
