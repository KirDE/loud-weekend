-- The page lists arrival facts in the order of this type.
ALTER TYPE "EditionArrivalKind" ADD VALUE IF NOT EXISTS 'station' BEFORE 'shuttle';
ALTER TYPE "EditionArrivalKind" ADD VALUE IF NOT EXISTS 'parking' BEFORE 'camper';
