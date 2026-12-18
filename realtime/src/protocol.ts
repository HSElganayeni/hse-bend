// Phoenix channel messages, as spoken by supabase-js (realtime-js), supabase-swift and supabase-kt.
//   vsn 1.0.0: JSON object  {join_ref, ref, topic, event, payload}
//   vsn 2.0.0: JSON array   [join_ref, ref, topic, event, payload]
//              + binary "user broadcast push" frames from the client (kind 3)
export interface Msg {
  join_ref: string | null;
  ref: string | null;
  topic: string;
  event: string;
  payload: any;
}
export type Vsn = '1.0.0' | '2.0.0';

const str = (v: unknown) => (typeof v === 'string' ? v : v == null ? null : String(v));

export function decode(data: Buffer, isBinary: boolean, vsn: Vsn): Msg | null {
  if (isBinary) return vsn === '2.0.0' ? decodeBinaryPush(data) : null;
  let v: any;
  try {
    v = JSON.parse(data.toString('utf8'));
  } catch {
    return null;
  }
  if (vsn === '2.0.0') {
    if (!Array.isArray(v) || v.length !== 5) return null;
    const [join_ref, ref, topic, event, payload] = v;
    if (typeof topic !== 'string' || typeof event !== 'string') return null;
    return { join_ref: str(join_ref), ref: str(ref), topic, event, payload: payload ?? {} };
  }
  if (!v || typeof v !== 'object' || typeof v.topic !== 'string' || typeof v.event !== 'string') return null;
  return { join_ref: str(v.join_ref), ref: str(v.ref), topic: v.topic, event: v.event, payload: v.payload ?? {} };
}

// kind(1)=3, join_ref len, ref len, topic len, user event len, metadata len, encoding (0 binary, 1 JSON),
// then the strings, then the user payload.
function decodeBinaryPush(buf: Buffer): Msg | null {
  if (buf.length < 7 || buf[0] !== 3) return null;
  const lens = [buf[1]!, buf[2]!, buf[3]!, buf[4]!, buf[5]!];
  const encoding = buf[6];
  let off = 7;
  const take = (n: number) => {
    if (off + n > buf.length) throw new Error('short frame');
    const s = buf.subarray(off, off + n).toString('utf8');
    off += n;
    return s;
  };
  try {
    const joinRef = take(lens[0]!);
    const ref = take(lens[1]!);
    const topic = take(lens[2]!);
    const userEvent = take(lens[3]!);
    const meta = take(lens[4]!);
    const rest = buf.subarray(off);
    if (encoding !== 1) return null; // raw binary payloads are not supported (JSON only)
    const payload = JSON.parse(rest.toString('utf8') || 'null');
    const extra = meta ? JSON.parse(meta) : {};
    return {
      join_ref: joinRef || null,
      ref: ref || null,
      topic,
      event: 'broadcast',
      payload: { ...(extra && typeof extra === 'object' ? extra : {}), type: 'broadcast', event: userEvent, payload },
    };
  } catch {
    return null;
  }
}

export function encode(m: Msg, vsn: Vsn): string {
  return vsn === '2.0.0'
    ? JSON.stringify([m.join_ref, m.ref, m.topic, m.event, m.payload])
    : JSON.stringify({ join_ref: m.join_ref, ref: m.ref, topic: m.topic, event: m.event, payload: m.payload });
}

export const reply = (m: Msg, status: 'ok' | 'error', response: unknown = {}): Msg => ({
  join_ref: m.join_ref,
  ref: m.ref,
  topic: m.topic,
  event: 'phx_reply',
  payload: { status, response },
});
