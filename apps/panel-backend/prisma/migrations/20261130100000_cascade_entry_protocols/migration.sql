-- 21.1: a cascade entry serves several protocols. The list is the main record;
-- `entry_protocol` stays as the primary (first in canonical order) for the 20.4
-- rollback and old readers.
ALTER TABLE "cascade_positions" ADD COLUMN "entry_protocols" VARCHAR(32)[] NOT NULL DEFAULT ARRAY[]::VARCHAR(32)[];
UPDATE "cascade_positions" SET "entry_protocols" = ARRAY["entry_protocol"] WHERE "entry_protocol" IS NOT NULL;
