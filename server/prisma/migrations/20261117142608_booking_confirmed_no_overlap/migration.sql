-- Prisma cannot model exclusion constraints; keep this by hand.
-- Only CONFIRMED bookings hold inventory (PENDING is an unpaid intent and may
-- overlap), so the partial predicate must stay in sync with the availability
-- check in BookingService. Dates are compared as whole days, half-open, so a
-- checkout day may be the next check-in day. The columns are TIMESTAMP(3)
-- without time zone, so the ::date cast is immutable and usable in an index.
CREATE EXTENSION IF NOT EXISTS btree_gist;

ALTER TABLE "bookings"
  ADD CONSTRAINT "bookings_confirmed_no_overlap"
  EXCLUDE USING gist (
    "propertyId" WITH =,
    daterange("checkIn"::date, "checkOut"::date, '[)') WITH &&
  )
  WHERE (status = 'CONFIRMED');
