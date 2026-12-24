-- The festival pass is sold out while the organizer sells tickets for single days.
ALTER TYPE "TicketStatus" ADD VALUE IF NOT EXISTS 'DAY_TICKETS_ONLY';
