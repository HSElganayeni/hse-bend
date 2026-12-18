Default (empty) folder for project migrations.

For a real project, point the stack at your own folder in `.env`, e.g.:

    PROJECT_MIGRATIONS_DIR=../supabase/migrations

Files ending in `.sql` are applied once each, in name order (Supabase style: `20261119120000_create_orders.sql`).
