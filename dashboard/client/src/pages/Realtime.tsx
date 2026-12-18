import { useCallback, useEffect, useState } from 'react';
import { IconCopy } from '../ui/icons';
import { api } from '../api';
import { ErrorBox } from '../ui/kit';
import { confirm, toast } from '../ui/feedback';
import { BackLink } from '../ui/back';

interface RtTable {
  name: string;
  rls: boolean;
  realtime: boolean;
  hasPrimaryKey: boolean;
}
interface Rule {
  name: string;
  cmd: string;
  roles: string[];
  qual: string | null;
  withCheck: string | null;
}
interface RtData {
  running: boolean;
  connections: number | null;
  channels: number | null;
  privateOnly: boolean;
  privateOnlyForced: boolean;
  tables: RtTable[];
  privateRules: Rule[];
}

const enc = encodeURIComponent;

function snippets(table: string): Record<string, string> {
  return {
    JavaScript: `const channel = supabase
  .channel('${table}-changes')
  .on('postgres_changes',
      { event: '*', schema: 'public', table: '${table}' },
      (change) => console.log(change))
  .subscribe()

// later: supabase.removeChannel(channel)`,
    Swift: `let channel = supabase.channel("${table}-changes")
let changes = channel.postgresChange(AnyAction.self, schema: "public", table: "${table}")
await channel.subscribe()

for await change in changes {
  print(change)
}`,
    Kotlin: `val channel = supabase.channel("${table}-changes")
val changes = channel.postgresChangeFlow<PostgresAction>(schema = "public") {
    table = "${table}"
}
changes.onEach { println(it) }.launchIn(scope)
channel.subscribe()`,
    'Private channel rule': `-- Users may receive (SELECT) and send (INSERT) only on "room:<their id>".
-- Apps join with: supabase.channel('room:' + userId, { config: { private: true } })
CREATE POLICY "own room: receive" ON realtime.messages
  FOR SELECT TO authenticated
  USING (realtime.topic() = 'room:' || auth.uid()::text);

CREATE POLICY "own room: send" ON realtime.messages
  FOR INSERT TO authenticated
  WITH CHECK (realtime.topic() = 'room:' || auth.uid()::text);`,
  };
}

export function Realtime() {
  const [d, setD] = useState<RtData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lang, setLang] = useState('JavaScript');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setD(await api.get<RtData>('/api/realtime'));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  const toggleTable = async (t: RtTable, enabled: boolean) => {
    setBusy(true);
    try {
      await api.post(`/api/tables/${enc(t.name)}/realtime`, { enabled });
      toast(enabled ? `Realtime is on for ${t.name}.` : `Realtime is off for ${t.name}.`);
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const togglePrivateOnly = async (privateOnly: boolean) => {
    if (
      privateOnly &&
      !(await confirm('Turn off public channels?', {
        detail:
          'Apps using public channels (broadcast, presence) are disconnected from them. Only private channels allowed by your rules keep working.',
        confirmLabel: 'Turn off',
      }))
    )
      return;
    setBusy(true);
    try {
      await api.put('/api/realtime/settings', { privateOnly });
      toast(privateOnly ? 'Public channels are off.' : 'Public channels are on.');
      await load();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const on = d?.tables.filter((t) => t.realtime) ?? [];
  const example = on[0]?.name ?? d?.tables[0]?.name ?? 'your_table';
  const code = snippets(example)[lang]!;

  return (
    <div className="page">
      <header className="page-head">
        <div>
          <BackLink />
          <h1>Realtime</h1>
          <p className="muted">Send database changes and messages to your apps the moment they happen.</p>
        </div>
      </header>
      <ErrorBox error={error} />
      {d && (
        <div className="settings wide">
          <section className="panel rt-status">
            <div className="rt-stat">
              <span className={`lamp ${d.running ? '' : 'bad'}`} aria-hidden="true" />
              <span>{d.running ? 'Running' : 'Not responding'}</span>
            </div>
            <div className="rt-stat">
              <strong>{d.connections ?? '—'}</strong>
              <span className="muted">apps connected</span>
            </div>
            <div className="rt-stat">
              <strong>{d.channels ?? '—'}</strong>
              <span className="muted">open channels</span>
            </div>
            <div className="rt-stat">
              <strong>{on.length}</strong>
              <span className="muted">{on.length === 1 ? 'table sends changes' : 'tables send changes'}</span>
            </div>
          </section>

          <section className="panel">
            <h3>Tables</h3>
            <p className="muted small">
              Turned-on tables send every added, changed and removed row to apps that listen. Each user only gets rows
              the table's access rules let them read.
            </p>
            {d.tables.length === 0 ? (
              <p className="muted">
                No tables yet. <a href="#tables/+new">Make a table</a>, then turn realtime on for it here.
              </p>
            ) : (
              <ul className="rt-tables">
                {d.tables.map((t) => (
                  <li key={t.name}>
                    <a href={`#tables/${enc(t.name)}`} className="rt-name">
                      {t.name}
                    </a>
                    <span className="muted small">
                      {!t.hasPrimaryKey
                        ? 'Needs a primary key'
                        : !t.rls
                          ? 'No access rules: every signed-in app sees all rows'
                          : ''}
                    </span>
                    <label className="switch">
                      <input
                        type="checkbox"
                        checked={t.realtime}
                        disabled={busy || (!t.hasPrimaryKey && !t.realtime)}
                        onChange={(e) => void toggleTable(t, e.currentTarget.checked)}
                        aria-label={`Realtime for ${t.name}`}
                      />
                      <span className="switch-track" aria-hidden="true" />
                    </label>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h3>Public channels</h3>
              <label className="switch" style={{ marginLeft: 'auto' }}>
                <input
                  type="checkbox"
                  checked={!d.privateOnly}
                  disabled={busy || d.privateOnlyForced}
                  onChange={(e) => void togglePrivateOnly(!e.currentTarget.checked)}
                />
                <span className="switch-track" aria-hidden="true" />
                {d.privateOnly ? 'Off' : 'On'}
              </label>
            </div>
            <p className="muted small">
              Public channels (broadcast and presence) can be joined by anyone who has your app's API key. Turn them off
              when every channel should go through private-channel rules.
              {d.privateOnlyForced && ' Locked off by REALTIME_PRIVATE_ONLY in .env.'}
            </p>
          </section>

          <section className="panel">
            <h3>Private-channel rules</h3>
            <p className="muted small">
              Rules on <code>realtime.messages</code> decide who may join a private channel (receive) and send to it.
              No rules means nobody can use private channels. Add rules with the SQL editor or your migrations.
            </p>
            {d.privateRules.length === 0 ? (
              <p className="muted">No rules yet.</p>
            ) : (
              <ul className="rt-rules">
                {d.privateRules.map((r) => (
                  <li key={r.name}>
                    <strong>{r.name}</strong>
                    <span className="muted small">
                      {r.cmd === 'SELECT' ? 'receive' : r.cmd === 'INSERT' ? 'send' : r.cmd.toLowerCase()} ·{' '}
                      {r.roles.join(', ')}
                    </span>
                    <code className="rt-rule-sql">{r.qual ?? r.withCheck}</code>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="panel">
            <div className="panel-head">
              <h3>Connect your app</h3>
              <button
                className="btn ghost small"
                style={{ marginLeft: 'auto' }}
                onClick={() => navigator.clipboard.writeText(code).then(() => toast('Copied.'))}
              >
                <IconCopy size={14} /> Copy
              </button>
            </div>
            <div className="tabs" role="tablist">
              {Object.keys(snippets('')).map((l) => (
                <button key={l} role="tab" aria-selected={lang === l} className={lang === l ? 'active' : ''} onClick={() => setLang(l)}>
                  {l}
                </button>
              ))}
            </div>
            <pre className="code-output">{code}</pre>
          </section>
        </div>
      )}
    </div>
  );
}
