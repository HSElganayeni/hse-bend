import { pool } from './db.js';

export interface Ctx {
  ip: string | null;
  userAgent: string | null;
}

/** Records a security event. Never throws (auditing must not break auth). */
export async function audit(
  action: string,
  ctx: Ctx,
  userId: string | null = null,
  details: Record<string, unknown> = {},
): Promise<void> {
  try {
    await pool.query(
      'INSERT INTO auth.audit_log (user_id, action, ip, user_agent, details) VALUES ($1, $2, $3, $4, $5)',
      [userId, action, ctx.ip, ctx.userAgent?.slice(0, 512) ?? null, details],
    );
  } catch (err) {
    console.error('audit log write failed:', (err as Error).message);
  }
}
