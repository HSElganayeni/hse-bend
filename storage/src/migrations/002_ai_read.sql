-- Read access for AI assistants (role hse_ai, made by platform migration 010). On a fresh install
-- 010 runs before these tables exist, so the grant is (re)done here. Harmless if already granted.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hse_ai') THEN
    EXECUTE 'GRANT SELECT ON storage.buckets, storage.objects TO hse_ai';
  END IF;
END $$;
