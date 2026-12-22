// Runs every suite (or the ones named: node run-all.mjs auth storage), then removes test data.
import { cleanup, db, ok, summary } from './lib.mjs';

const ALL = ['projects', 'multiproject', 'promote', 'archive', 'auth', 'signing', 'captcha', 'data', 'storage', 'functions', 'automations', 'realtime', 'messaging', 'rules', 'account', 'admins', 'ai', 'alerts', 'designer', 'grid', 'enums', 'dbcode', 'keys', 'transfer', 'schemas', 'supabase'];
const wanted = process.argv.slice(2).filter((a) => ALL.includes(a));
const suites = wanted.length ? wanted : ALL;

if (process.env.HSE_ENV === 'production') {
  console.error('Refusing to run: HSE_ENV=production. Tests are for dev/test instances only.');
  process.exit(2);
}

const started = Date.now();
console.log(`HSE - BEnd tests · ${suites.join(', ')}`);
for (const s of suites) {
  try {
    await (await import(`./${s}.test.mjs`)).default();
  } catch (e) {
    // a suite that crashes counts as a failure (and shows the reason)
    ok(false, `${s} stopped with an error: ${e.stack ?? e}`);
  }
}
console.log('\nCleaning up test data…');
await cleanup().catch((e) => console.log(`  cleanup error: ${e.message}`));
await db.end();

const { passed, failed } = summary();
console.log(`\n${failed.length ? '✗' : '✓'} ${passed} passed, ${failed.length} failed · ${Math.round((Date.now() - started) / 1000)} s`);
for (const f of failed) console.log(`   ✗ ${f.suite ? `${f.suite} — ` : ''}${f.msg}`);
process.exit(failed.length ? 1 : 0);
