// Security check: finds database objects that the API can reach without proper access rules.
import type { FastifyInstance } from 'fastify';
import { config } from '../config.js';
import { controlPool, pool } from '../db.js';
import { exposedSchemas } from './schemas.js';

export interface SecurityIssue {
  level: 'high' | 'warn';
  object: string;
  problem: string;
  fix: string;
}

const API_ROLES = ['anon', 'authenticated', 'public'];
const CHECKS_USER = /auth\.(uid|jwt|email|role)\(\)|mfa_satisfied|current_user|session_user/i;

export async function securityCheck(): Promise<SecurityIssue[]> {
  const issues: SecurityIssue[] = [];

  // 1. Tables without access rules (RLS off): signed-in users can read and change every row.
  // (every schema the API serves: public, and any other turned on in Database → Schemas)
  const noRls = await pool.query<{ name: string }>(
    `SELECT CASE WHEN n.nspname = 'public' THEN c.relname ELSE n.nspname || '.' || c.relname END AS name
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = ANY($1) AND c.relkind IN ('r','p') AND NOT c.relrowsecurity ORDER BY n.nspname <> 'public', 1`,
    [await exposedSchemas()],
  );
  for (const r of noRls.rows) {
    issues.push({
      level: 'high',
      object: `table ${r.name}`,
      problem: 'Access rules (RLS) are off, so every signed-in user can read and change every row.',
      fix: 'Table Editor → this table → turn access rules on.',
    });
  }

  // 2. Views that run with the owner's rights (ignore the tables' access rules).
  const views = await pool.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'v'
       AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=on'] OR c.reloptions @> ARRAY['security_invoker=true'], false)
       AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))
     ORDER BY 1`,
  );
  for (const r of views.rows) {
    issues.push({
      level: 'high',
      object: `view ${r.name}`,
      problem: "This view ignores the access rules of its tables, so users can see other people's rows.",
      fix: `SQL Editor: ALTER VIEW public."${r.name}" SET (security_invoker = on);`,
    });
  }

  // 3. Materialized views reachable from the API (they can't have access rules).
  const mviews = await pool.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind = 'm'
       AND (has_table_privilege('anon', c.oid, 'SELECT') OR has_table_privilege('authenticated', c.oid, 'SELECT'))
     ORDER BY 1`,
  );
  for (const r of mviews.rows) {
    issues.push({
      level: 'high',
      object: `materialized view ${r.name}`,
      problem: 'Materialized views have no access rules; every row is visible through the API.',
      fix: `If that is not intended: REVOKE ALL ON public."${r.name}" FROM anon, authenticated;`,
    });
  }

  // 4. Functions that run with the owner's rights and that API users can call.
  const definer = await pool.query<{ name: string; full: boolean }>(
    `SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS name,
            (SELECT r.rolsuper FROM pg_roles r WHERE r.oid = p.proowner) AS full
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prosecdef
       AND (has_function_privilege('anon', p.oid, 'EXECUTE') OR has_function_privilege('authenticated', p.oid, 'EXECUTE'))
     ORDER BY 1`,
  );
  for (const r of definer.rows) {
    issues.push(
      r.full
        ? {
            level: 'high',
            object: `function ${r.name}`,
            problem: 'Runs as the database superuser (full rights over the whole database and server) and can be called from the API.',
            fix: 'Database → Functions → open it → Runs as: "The owner, limited rights". Also make sure it checks who is calling (auth.uid()).',
          }
        : {
            level: 'warn',
            object: `function ${r.name}`,
            problem: 'Runs as the owner (skips access rules) and can be called from the API.',
            fix: 'Make sure it checks who is calling (auth.uid()), or remove EXECUTE from anon / authenticated.',
          },
    );
  }

  // 5. Permissive write rules that don't check who the user is.
  const policies = await pool.query<{ schema: string; table: string; name: string; cmd: string; roles: string[]; qual: string | null; with_check: string | null }>(
    `SELECT schemaname AS schema, tablename AS "table", policyname AS name, cmd, roles::text[] AS roles, qual, with_check
     FROM pg_policies
     WHERE permissive = 'PERMISSIVE' AND cmd IN ('INSERT', 'UPDATE', 'DELETE', 'ALL')
       AND (schemaname = 'public' OR (schemaname = 'storage' AND tablename = 'objects'))
     ORDER BY 1, 2, 3`,
  );
  for (const p of policies.rows) {
    if (!p.roles.some((r) => API_ROLES.includes(r))) continue;
    if (CHECKS_USER.test(`${p.qual ?? ''} ${p.with_check ?? ''}`)) continue;
    const anyone = p.roles.includes('anon') || p.roles.includes('public');
    const files = p.schema === 'storage';
    issues.push({
      level: anyone ? 'high' : 'warn',
      object: files ? `file rule "${p.name}"` : `rule "${p.name}" on ${p.table}`,
      problem: `${anyone ? 'Anyone, even without signing in,' : 'Any signed-in user (anyone who signs up)'} can ${
        files ? 'upload, replace or delete files' : 'add, change or delete rows'
      } — the rule doesn't check who the user is.`,
      fix: files
        ? 'Prefer "Users manage their own folder" unless this is really intended.'
        : 'Prefer "Owner only" (user_id = auth.uid()) unless this is really intended.',
    });
  }

  // 6. Dashboard admins without 2-step sign-in (a stolen password = full control).
  const no2 = await pool
    .query<{ email: string }>(`SELECT email FROM hse_dashboard.admins WHERE totp_enabled_at IS NULL AND password_hash <> 'test-session-only' ORDER BY email`)
    .catch(() => ({ rows: [] as { email: string }[] }));
  for (const a of no2.rows) {
    issues.push({
      level: config.isProduction || config.publicDomain ? 'high' : 'warn',
      object: `dashboard admin ${a.email}`,
      problem: config.publicDomain
        ? `Signs in with a password only (no 2-step), and the dashboard is on the internet (${config.publicDomain}).`
        : 'Signs in with a password only (no 2-step).',
      fix: 'Your account (bottom-left) → 2-step sign-in → Set up.',
    });
  }

  // 7. AI keys that can change things (full database rights while they last).
  const writeKeys = await controlPool
    .query<{ name: string; expires_at: Date | null }>(
      `SELECT name, expires_at FROM hse_dashboard.ai_keys
       WHERE can_write AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now()) ORDER BY name`,
    )
    .catch(() => ({ rows: [] as { name: string; expires_at: Date | null }[] }));
  for (const k of writeKeys.rows) {
    issues.push({
      level: config.isProduction || !k.expires_at ? 'high' : 'warn',
      object: `AI key "${k.name}"`,
      problem: `Can change the database with full rights${k.expires_at ? ` until ${k.expires_at.toISOString().slice(0, 10)}` : ' and never expires'}.`,
      fix: 'Settings → AI assistants → turn it off when you are done.',
    });
  }

  return issues.sort((a, b) => (a.level === b.level ? 0 : a.level === 'high' ? -1 : 1));
}

export async function securityRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/security-check', async () => ({ issues: await securityCheck() }));
}
