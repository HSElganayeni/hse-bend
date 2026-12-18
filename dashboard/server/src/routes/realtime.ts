// Realtime page: status from the realtime service, tables with Realtime on, public-channel switch.
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { pool } from '../db.js';
import { logActivity } from '../admin-auth.js';

interface Health {
  connections?: number;
  channels?: number;
  privateOnly?: boolean;
  privateOnlyForced?: boolean;
}

export async function realtimeRoutes(app: FastifyInstance) {
  app.get('/api/realtime', async () => {
    const health = await fetch(`${config.realtimeUrl}/health`, { signal: AbortSignal.timeout(2_000) })
      .then((r) => (r.ok ? (r.json() as Promise<Health>) : null))
      .catch(() => null);
    const [tables, settings, rules] = await Promise.all([
      pool.query(
        `SELECT c.relname AS name, c.relrowsecurity AS rls,
                EXISTS (SELECT 1 FROM pg_publication_tables p WHERE p.pubname = 'supabase_realtime'
                          AND p.schemaname = 'public' AND p.tablename = c.relname) AS realtime,
                EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary) AS "hasPrimaryKey"
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind = 'r'
          ORDER BY c.relname`,
      ),
      pool.query<{ private_only: boolean }>('SELECT private_only FROM realtime.settings LIMIT 1').catch(() => ({ rows: [] })),
      pool.query(
        `SELECT policyname AS name, cmd, roles::text[] AS roles, qual, with_check AS "withCheck"
           FROM pg_policies WHERE schemaname = 'realtime' AND tablename = 'messages' ORDER BY policyname`,
      ),
    ]);
    return {
      running: !!health,
      connections: health?.connections ?? null,
      channels: health?.channels ?? null,
      privateOnly: settings.rows[0]?.private_only === true || health?.privateOnlyForced === true,
      privateOnlyForced: health?.privateOnlyForced === true,
      tables: tables.rows,
      privateRules: rules.rows,
    };
  });

  app.put('/api/realtime/settings', async (req) => {
    const privateOnly = ((req.body ?? {}) as { privateOnly?: unknown }).privateOnly === true;
    await pool.query('UPDATE realtime.settings SET private_only = $1, updated_at = now()', [privateOnly]);
    await logActivity(req, privateOnly ? 'realtime_private_only_on' : 'realtime_private_only_off');
    return { ok: true };
  });
}
