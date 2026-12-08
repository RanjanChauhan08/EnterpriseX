import type { Db } from '../../db/pool.js';
import { unprocessable } from '../../lib/errors.js';

/**
 * Stock movements with moving-average valuation. Every movement writes the append-only stock ledger and
 * the running level in the same transaction; the ledger key makes a retried movement a no-op.
 * Row lock (FOR UPDATE) on the level serializes concurrent movements of one item in one warehouse, which
 * is what keeps the average cost correct (INC-3, incorrect stock valuation).
 */
interface Move {
  itemId: string;
  warehouseId: string;
  qty: number;
  sourceType: string;
  sourceId: string;
  key: string;
  userId?: string | null;
}

async function lockLevel(db: Db, itemId: string, warehouseId: string) {
  await db.query(`INSERT INTO stock_levels (item_id, warehouse_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [itemId, warehouseId]);
  const { rows } = await db.query<{ qty: string; value_cents: string }>(
    `SELECT qty, value_cents FROM stock_levels WHERE item_id = $1 AND warehouse_id = $2 FOR UPDATE`,
    [itemId, warehouseId],
  );
  return { qty: Number(rows[0].qty), value: Number(rows[0].value_cents) };
}

async function alreadyMoved(db: Db, key: string) {
  const { rows } = await db.query<{ value_cents: string }>('SELECT value_cents FROM stock_ledger WHERE idempotency_key = $1', [key]);
  return rows[0] ? Math.abs(Number(rows[0].value_cents)) : null;
}

async function write(db: Db, m: Move, movement: string, qty: number, value: number) {
  await db.query(
    `UPDATE stock_levels SET qty = qty + $3, value_cents = value_cents + $4, updated_at = now() WHERE item_id = $1 AND warehouse_id = $2`,
    [m.itemId, m.warehouseId, qty, value],
  );
  await db.query(
    `INSERT INTO stock_ledger (item_id, warehouse_id, movement, qty, value_cents, source_type, source_id, idempotency_key, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [m.itemId, m.warehouseId, movement, qty, value, m.sourceType, m.sourceId, m.key, m.userId ?? null],
  );
}

/** Adds stock at a known cost (goods receipt, positive adjustment). Returns the value added. */
export async function receiveStock(db: Db, m: Move & { valueCents: number; movement?: string }) {
  const done = await alreadyMoved(db, m.key);
  if (done !== null) return done;
  await lockLevel(db, m.itemId, m.warehouseId);
  await write(db, m, m.movement ?? 'receipt', m.qty, m.valueCents);
  return m.valueCents;
}

/**
 * Removes stock at the current moving-average cost (delivery, negative adjustment, receipt reversal when
 * valueCents is given). Issuing the last unit takes the whole remaining value, so no rounding residue is
 * ever left on an empty bin. Returns the value removed.
 */
export async function issueStock(db: Db, m: Move & { movement?: string; valueCents?: number }) {
  const done = await alreadyMoved(db, m.key);
  if (done !== null) return done;
  const level = await lockLevel(db, m.itemId, m.warehouseId);
  if (level.qty < m.qty)
    throw unprocessable('INSUFFICIENT_STOCK', 'Not enough stock in this warehouse.', { itemId: m.itemId, available: level.qty, requested: m.qty });
  const value =
    m.valueCents !== undefined
      ? Math.min(m.valueCents, level.value)
      : level.qty === m.qty
        ? level.value
        : Math.round((level.value * m.qty) / level.qty);
  await write(db, m, m.movement ?? 'issue', -m.qty, -(level.qty === m.qty ? level.value : value));
  return level.qty === m.qty ? level.value : value;
}
