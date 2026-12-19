// The project environment of the current request (docs/TECHNICAL.md): its token secret, its
// public address, and per-environment values derived from them.
import { config } from './config.js';
import { projects } from './db.js';

export const env = () => projects.current();

/** Token-signing secret of the current environment (JWT_SECRET for the first project). */
export const jwtSecret = () => env().jwtSecret;
/** Secret for what the environment stores (codes, settings): stays the same when keys are reset. */
export const dataSecret = () => env().dataSecret;

/** Public API address of the current environment (…/p/<ref> for other environments). */
export const apiUrl = () => `${config.apiExternalUrl}${env().path}`;

const memo = new Map<string, unknown>();
/** A value computed once per environment (keys derived from its secret, …). */
export function perEnv<T>(name: string, make: (e: { jwtSecret: string; dataSecret: string }) => T): T {
  const e = env();
  const k = `${name}:${e.id}:${e.jwtSecret}`;
  if (!memo.has(k)) memo.set(k, make(e));
  return memo.get(k) as T;
}
