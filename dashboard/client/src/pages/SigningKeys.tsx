// Settings → Secret key → Token signing key: the ES256 key that signs users' access tokens in this
// environment (auth/src/signing.ts). Rotating is safe: nobody is signed out, apps need no change.
import { useEffect, useState } from 'react';
import { api } from '../api';
import { Badge, ErrorBox } from '../ui/kit';
import { confirm, toast } from '../ui/feedback';

interface Key {
  kid: string;
  created_at: string;
  active_from: string;
  retired_at: string | null;
  status: 'signing' | 'next' | 'old';
}
const TONE = { signing: 'ok', next: 'warn', old: 'muted' } as const;
const LABEL = { signing: 'signing now', next: 'starts soon', old: 'old: kept until its tokens expire' } as const;

export function SigningKeys() {
  const [keys, setKeys] = useState<Key[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api
      .get<{ keys: Key[] }>('/api/signing-keys')
      .then((d) => setKeys(d.keys))
      .catch((e: Error) => setError(e.message));
  }, []);

  async function rotate() {
    const yes = await confirm('Make a new signing key?', {
      detail: 'It starts signing in about a minute. Nobody is signed out and apps need no change; the old key keeps working until its tokens expire.',
      confirmLabel: 'Rotate',
    });
    if (!yes) return;
    setBusy(true);
    try {
      setKeys((await api.post<{ keys: Key[] }>('/api/signing-keys/rotate')).keys);
      toast('New signing key made.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="panel">
      <div className="panel-head">
        <h3>Token signing key</h3>
        <button className="btn small" disabled={busy || !keys} onClick={() => void rotate()}>
          Rotate
        </button>
      </div>
      <p className="muted small">
        Signs your users&apos; sign-in tokens (ES256). Apps and servers can check a token with the public keys at{' '}
        <code>/auth/v1/.well-known/jwks.json</code>, no secret needed. Rotate now and then. The old key is
        still accepted for about an hour, until its last tokens expire.
      </p>
      <ErrorBox error={error} />
      {keys && (
        <table className="grid">
          <tbody>
            {keys.map((k) => (
              <tr key={k.kid}>
                <td>
                  <code>{k.kid}</code>
                </td>
                <td>
                  <Badge tone={TONE[k.status]}>{LABEL[k.status]}</Badge>
                </td>
                <td className="muted small">made {new Date(k.created_at).toLocaleString()}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
