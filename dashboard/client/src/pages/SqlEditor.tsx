import { useState } from 'react';
import { api, show } from '../api';
import { ErrorBox } from '../ui/kit';
import { confirm } from '../ui/feedback';
import { IconPlay, IconWarning } from '../ui/icons';
import { selectedEnv, useEnvRef, useProjects } from '../ui/projects';
import { BackLink } from '../ui/back';

interface Result {
  command: string;
  rowCount: number | null;
  fields: string[];
  rows: Record<string, unknown>[];
  truncated: boolean;
}

const SNIPPETS: { label: string; sql: string }[] = [
  { label: 'List tables', sql: "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public';" },
  { label: 'Recent sign-ups', sql: 'SELECT id, email, created_at FROM auth.users ORDER BY created_at DESC LIMIT 20;' },
  { label: 'Table sizes', sql: "SELECT relname AS table, pg_size_pretty(pg_total_relation_size(relid)) AS size\nFROM pg_catalog.pg_statio_user_tables ORDER BY pg_total_relation_size(relid) DESC;" },
  { label: 'Access rules', sql: "SELECT tablename, policyname, cmd, roles FROM pg_policies WHERE schemaname = 'public';" },
];

/** Words of statements that change data or structure (comments and quoted text ignored). */
const WRITE_WORDS = ['insert', 'update', 'delete', 'truncate', 'drop', 'alter', 'create', 'grant', 'revoke', 'merge', 'copy', 'call', 'do', 'reindex', 'vacuum', 'cluster', 'refresh'];
function writesIn(sql: string): string[] {
  const bare = sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\$([A-Za-z_]*)\$[\s\S]*?\$\1\$/g, ' ')
    .replace(/\b[eE]'(?:[^'\\]|\\.|'')*'/g, ' ')
    .replace(/'(?:[^']|'')*'/g, ' ')
    .replace(/"(?:[^"]|"")*"/g, ' ')
    .toLowerCase();
  const found = new Set<string>();
  for (const w of bare.match(/\b[a-z]+\b/g) ?? []) if (WRITE_WORDS.includes(w)) found.add(w.toUpperCase());
  return [...found];
}

export function SqlEditor({ floating = false }: { floating?: boolean }) {
  const [projects] = useProjects();
  const prod = (projects ? selectedEnv(projects) : null)?.env.kind === 'production';
  const [sql, setSql] = useState('SELECT now();');
  const [results, setResults] = useState<Result[] | null>(null);
  const [ms, setMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Another environment picked: its results would be misleading, the query stays.
  const env = useEnvRef();
  const [shownEnv, setShownEnv] = useState(env);
  if (env !== shownEnv) {
    setShownEnv(env);
    setResults(null);
    setError(null);
    setMs(null);
  }

  async function run() {
    const writes = prod ? writesIn(sql) : [];
    if (
      writes.length &&
      !(await confirm('Run this in production?', {
        detail: `It changes live data or structure (${writes.join(', ')}). Apps use this database right now and there is no undo. If you can, try it in a dev environment first.`,
        confirmLabel: 'Run in production',
      }))
    )
      return;
    setBusy(true);
    setError(null);
    try {
      const d = await api.post<{ results: Result[]; ms: number }>('/api/sql', { query: sql });
      setResults(d.results);
      setMs(d.ms);
    } catch (e) {
      const err = e as Error & { detail?: string | null };
      setError(err.detail ? `${err.message}\n${err.detail}` : err.message);
      setResults(null);
    } finally {
      setBusy(false);
    }
  }

  const runButton = (
    <button className={`btn primary ${floating ? 'small' : ''}`} onClick={run} disabled={busy}>
      {busy ? 'Running…' : <><IconPlay size={13} /> Run</>}
    </button>
  );
  const editor = (
    <textarea
      className={floating ? 'sql-input sql-input-float' : 'sql-input'}
      value={sql}
      spellCheck={false}
      onChange={(e) => setSql(e.target.value)}
      onKeyDown={(e) => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          run();
        }
      }}
    />
  );

  return (
    <div className={floating ? 'sql-float-body' : 'page'}>
      {floating ? (
        <div className="snippets">
          {runButton}
          {SNIPPETS.map((s) => (
            <button key={s.label} className="btn ghost small" onClick={() => setSql(s.sql)}>
              {s.label}
            </button>
          ))}
        </div>
      ) : (
        <>
          <header className="page-head">
            <div>
              <BackLink />
              <h1>SQL Editor</h1>
              <p className="muted">Runs as the database owner — full access. Ctrl/⌘ + Enter to run.</p>
            </div>
            {runButton}
          </header>
          <div className="snippets">
            {SNIPPETS.map((s) => (
              <button key={s.label} className="btn ghost small" onClick={() => setSql(s.sql)}>
                {s.label}
              </button>
            ))}
          </div>
        </>
      )}
      {prod && (
        <p className="sql-prod-note">
          <IconWarning size={14} /> Production: changes here reach live apps right away. Statements that change data or structure ask first.
        </p>
      )}
      {editor}
      <ErrorBox error={error} />
      {results && (
        <div className="results">
          <p className="muted small">Done in {ms} ms</p>
          {results.map((r, i) => (
            <div key={i} className="result">
              <div className="muted small">
                {r.command} {r.rowCount !== null ? `· ${r.rowCount} row(s)` : ''}
                {r.truncated ? ' · showing first 1000' : ''}
              </div>
              {r.fields.length > 0 && (
                <div className="grid-wrap">
                  <table className="grid">
                    <thead>
                      <tr>
                        {r.fields.map((f) => (
                          <th key={f}>{f}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {r.rows.map((row, j) => (
                        <tr key={j}>
                          {r.fields.map((f) => (
                            <td key={f} className={row[f] === null ? 'null' : ''}>
                              {show(row[f])}
                            </td>
                          ))}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
