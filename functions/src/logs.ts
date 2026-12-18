// Per-function log files (JSON lines) that the dashboard reads: /data/logs/<name>.jsonl.
// Each file is capped; the previous one is kept as <name>.jsonl.1.
import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { FnEnv } from './envs.js';

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_MSG = 4000;
const sizes = new Map<string, number>();

export type LogEntry =
  | { kind: 'request'; id: string; v: number; method: string; path: string; status: number; ms: number; error?: string }
  | { kind: 'log'; id: string | null; v: number; level: 'info' | 'error'; msg: string }
  | { kind: 'system'; v: number; msg: string };

// Each project environment has its own log folder (the first project: the top folder).
const madeDirs = new Set<string>();
export function writeLog(env: FnEnv, name: string, entry: LogEntry): void {
  const file = join(env.logsDir, `${name}.jsonl`);
  if (!env.isDefault && !madeDirs.has(env.logsDir)) {
    try {
      mkdirSync(env.logsDir, { recursive: true, mode: 0o750 });
      madeDirs.add(env.logsDir);
    } catch {
      /* logging must never break a request */
    }
  }
  const sizeKey = file;
  const e = { t: new Date().toISOString(), ...entry } as Record<string, unknown>;
  if (typeof e.msg === 'string' && e.msg.length > MAX_MSG) e.msg = `${e.msg.slice(0, MAX_MSG)}… (cut)`;
  const line = `${JSON.stringify(e)}\n`;
  try {
    let size = sizes.get(sizeKey);
    if (size === undefined) {
      try {
        size = statSync(file).size;
      } catch {
        size = 0;
      }
    }
    if (size + line.length > MAX_BYTES) {
      renameSync(file, `${file}.1`);
      size = 0;
    }
    appendFileSync(file, line, { mode: 0o640 });
    sizes.set(sizeKey, size + Buffer.byteLength(line));
  } catch {
    // Logging must never break a request.
  }
}
