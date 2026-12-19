// Projects and environments (docs/TECHNICAL.md): an install always has its first project, which is
// the existing database (nothing moved) and answers at the API root as before.
import { dash, db, ok, section } from './lib.mjs';

export default async function () {
  section('Projects · the existing install is the first project');
  const projects = (await db.query('SELECT id, ref, name FROM hse_platform.projects')).rows;
  ok(projects.length >= 1, `at least one project (${projects.length})`);
  const envs = (await db.query('SELECT project_id, kind, ref, db_name, is_default FROM hse_platform.environments')).rows;
  const def = envs.filter((e) => e.is_default);
  ok(def.length === 1, 'exactly one environment answers at the API root');
  const cur = (await db.query('SELECT current_database() AS d')).rows[0].d;
  ok(def[0]?.db_name === cur && def[0]?.kind === 'production', `it is this database, as production (${def[0]?.db_name})`);
  ok(projects.some((p) => p.id === def[0]?.project_id), 'it belongs to a project');
  ok(projects.every((p) => /^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$/.test(p.ref)), 'project refs are address-safe');

  section('Projects · rules the database enforces');
  // each attempt on one connection, inside a transaction that is always rolled back
  const refused = async (sql, params) => {
    const c = await db.connect();
    try {
      await c.query('BEGIN');
      await c.query(sql, params);
      return false;
    } catch {
      return true;
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      c.release();
    }
  };
  ok(await refused(`INSERT INTO hse_platform.projects (ref, name) VALUES ('Bad Ref', 'x')`), 'a ref with spaces / capitals is refused');
  ok(await refused(`INSERT INTO hse_platform.projects (ref, name) VALUES ('-x', 'x')`), 'a ref starting with a dash is refused');
  ok(await refused(`INSERT INTO hse_platform.projects (ref, name) VALUES ($1, 'x')`, [projects[0].ref]), 'refs are unique');
  ok(
    await refused(
      `INSERT INTO hse_platform.environments (project_id, kind, ref, db_name, is_default) VALUES ($1, 'dev', 'hse-test-x', 'hse_test_x', true)`,
      [projects[0].id],
    ),
    'a second root environment is refused',
  );
  ok(
    await refused(`INSERT INTO hse_platform.environments (project_id, kind, ref, db_name) VALUES ($1, 'qa', 'hse-test-y', 'hse_test_y')`, [projects[0].id]),
    'only dev / staging / production',
  );
  const grants = (
    await db.query(`SELECT r.rolname FROM pg_roles r
      WHERE r.rolname IN ('anon','authenticated','service_role','authenticator','hse_auth','hse_storage','hse_scheduler','hse_realtime','hse_messaging','hse_ai')
        AND (has_table_privilege(r.oid, 'hse_platform.projects', 'SELECT') OR has_table_privilege(r.oid, 'hse_platform.environments', 'SELECT'))`)
  ).rows;
  ok(grants.length === 0, `apps and services can't read the project list (${grants.map((g) => g.rolname).join(', ') || 'none'})`);

  const view = (
    await db.query(`SELECT r.rolname, has_table_privilege(r.oid, 'hse_platform.environment_registry', 'SELECT') AS can
      FROM pg_roles r WHERE r.rolname IN ('anon','authenticated','service_role','hse_ai','authenticator','hse_auth','hse_storage')`)
  ).rows;
  const can = (n) => view.find((v) => v.rolname === n)?.can;
  ok(['anon', 'authenticated', 'service_role', 'hse_ai'].every((n) => can(n) === false), 'apps can\'t read the environment list');
  ok(['authenticator', 'hse_auth', 'hse_storage'].every((n) => can(n) === true), 'the services can (to find each environment\'s database)');
  const cols = (await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'hse_platform' AND table_name = 'environment_registry'`)).rows.map((c) => c.column_name);
  ok(!cols.some((c) => c !== 'key_version' && /secret|key|hash|password/.test(c)), `no secrets in it (key_version is only a counter) (${cols.join(', ')})`);

  section('Projects · dashboard');
  const r = await dash('GET', '/api/projects');
  const list = r.json?.projects ?? [];
  const env = list.flatMap((p) => p.environments).find((e) => e.is_default);
  ok(r.status === 200 && list.length === projects.length, 'projects are listed');
  ok(env && !env.apiUrl.includes('/p/'), `the first project keeps the root address (${env?.apiUrl})`);
  const anon = await dash('GET', '/api/projects', undefined, { cookie: null });
  ok(anon.status === 401, `not without signing in (${anon.status})`);
}
