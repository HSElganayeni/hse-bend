-- Database functions that "run as the owner" (SECURITY DEFINER, README → Database) get a limited
-- owner, hse_definer, instead of the database superuser. Runs in every database (the role itself
-- is shared by all of them).
--
-- hse_definer can: skip access rules (RLS), use the app's own tables and sequences (public and
-- any other app schema), call what signed-in users can call (auth.uid(), auth.jwt()…).
-- It can't: log in, read auth.users / storage internals, create roles or databases, read files or
-- run programs on the server. A function made with the dashboard's "full rights" choice keeps the
-- superuser as owner (the security check flags it).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'hse_definer') THEN
    CREATE ROLE hse_definer NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS;
  END IF;
END $$;
GRANT authenticated TO hse_definer;

-- the app's own schemas (the same list the dashboard's Database page uses)
DO $$
DECLARE s text;
BEGIN
  FOR s IN SELECT nspname FROM pg_namespace
            WHERE nspname NOT LIKE 'pg\_%' AND nspname NOT LIKE 'hse\_%'
              AND nspname <> ALL (ARRAY['auth','storage','realtime','extensions','messaging','graphql','graphql_public',
                                        'vault','information_schema','pgbouncer','cron'])
  LOOP
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO hse_definer', s);
    EXECUTE format('GRANT ALL ON ALL TABLES IN SCHEMA %I TO hse_definer', s);
    EXECUTE format('GRANT ALL ON ALL SEQUENCES IN SCHEMA %I TO hse_definer', s);
  END LOOP;
END $$;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON TABLES TO hse_definer;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT ALL ON SEQUENCES TO hse_definer;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO hse_definer;
