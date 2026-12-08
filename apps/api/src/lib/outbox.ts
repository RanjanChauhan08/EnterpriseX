import type { Db } from '../db/pool.js';

export type OutboxType =
  | 'notify'
  | 'po.approved'
  | 'po.rejected'
  | 'approval.requested'
  | 'invoice.exception'
  | 'payment.made'
  | 'ai.reindex';

/** Written in the same transaction as the business change, so an event exists if and only if the change committed. */
export async function emit(db: Db, type: OutboxType, payload: Record<string, unknown>) {
  await db.query('INSERT INTO outbox_events (type, payload) VALUES ($1, $2)', [type, JSON.stringify(payload)]);
}
