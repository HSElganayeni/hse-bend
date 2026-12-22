-- The report of an import from Supabase is kept with the environment it filled, to read again later.
-- CONTROL ONLY: this file runs in the install's own database, not in environment databases.
ALTER TABLE hse_platform.environments ADD COLUMN IF NOT EXISTS import_report jsonb;
