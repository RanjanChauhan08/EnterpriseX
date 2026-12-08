import { withTransaction } from '../../db/tx.js';
import type { Db } from '../../db/pool.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { ACC, docNumber, faultAt } from '../../lib/erp.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { assertBranch, assertWarehouse, type Scope } from '../../lib/scope.js';
import { assertTransition, PURCHASE_ORDER } from '../../lib/state.js';
import { postJournal, reverseJournal } from '../finance/ledger.js';
import { getPo } from '../procurement/service.js';
import { issueStock, receiveStock } from './stock.js';

export interface GrnInput {
  poId: string;
  idempotencyKey: string;
  deliveryNote?: string;
  lines: { poLineId: string; qty: number }[];
}

async function refreshPoStatus(tx: Db, poId: string, from: string) {
  const { rows } = await tx.query(`SELECT sum(qty) AS ordered, sum(received_qty) AS received FROM po_lines WHERE po_id = $1`, [poId]);
  const ordered = Number(rows[0].ordered);
  const received = Number(rows[0].received);
  const to = received === 0 ? 'approved' : received >= ordered ? 'received' : 'partially_received';
  if (to !== from) assertTransition(PURCHASE_ORDER, 'purchase order', from, to);
  await tx.query(`UPDATE purchase_orders SET status = $2, version = version + 1, updated_at = now() WHERE id = $1`, [poId, to]);
  return to;
}

/**
 * Goods receipt: stock in + GRNI journal (Dr Inventory / Cr Goods received not invoiced) + PO progress,
 * all in ONE transaction. If any part fails, nothing is kept (no stock without its journal, INC-5).
 * Replaying the same Idempotency-Key returns the original receipt.
 */
export async function postGoodsReceipt(scope: Scope, who: Actor, input: GrnInput, fault?: string | null, db?: Db) {
  const run = async (tx: Db) => {
    const prior = await tx.query(`SELECT * FROM goods_receipts WHERE idempotency_key = $1`, [input.idempotencyKey]);
    if (prior.rows[0]) return { ...prior.rows[0], replayed: true };
    const po = await getPo(tx, scope, input.poId, true);
    await assertWarehouse(tx, scope, po.warehouse_id);
    if (!['approved', 'partially_received'].includes(po.status))
      throw conflict('PO_NOT_RECEIVABLE', `Goods cannot be received against a ${po.status.replace(/_/g, ' ')} purchase order.`);
    const { rows: lines } = await tx.query(`SELECT * FROM po_lines WHERE po_id = $1 FOR UPDATE`, [po.id]);
    const byId = new Map(lines.map((l) => [l.id, l]));
    const number = await docNumber(tx, 'GRN');
    let total = 0;
    const planned = input.lines.map((l) => {
      const pl = byId.get(l.poLineId);
      if (!pl) throw notFound('PO line');
      if (Number(pl.received_qty) + l.qty > Number(pl.qty))
        throw unprocessable('OVER_RECEIPT', 'More than the ordered quantity cannot be received.', { poLineId: l.poLineId, remaining: Number(pl.qty) - Number(pl.received_qty) });
      const value = Math.round(l.qty * Number(pl.unit_price_cents));
      total += value;
      return { ...l, pl, value };
    });
    const { rows: gr } = await tx.query(
      `INSERT INTO goods_receipts (po_id, number, warehouse_id, total_cents, idempotency_key, delivery_note, received_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [po.id, number, po.warehouse_id, total, input.idempotencyKey, input.deliveryNote ?? null, who.actorId],
    );
    for (const p of planned) {
      await tx.query(`INSERT INTO gr_lines (gr_id, po_line_id, qty, unit_cost_cents) VALUES ($1,$2,$3,$4)`, [gr[0].id, p.poLineId, p.qty, p.pl.unit_price_cents]);
      await tx.query(`UPDATE po_lines SET received_qty = received_qty + $2 WHERE id = $1`, [p.poLineId, p.qty]);
      await receiveStock(tx, { itemId: p.pl.item_id, warehouseId: po.warehouse_id, qty: p.qty, valueCents: p.value, sourceType: 'goods_receipt', sourceId: gr[0].id, key: `grn:${gr[0].id}:${p.poLineId}`, userId: who.actorId });
    }
    faultAt('grn.after_stock', fault); // capstone: fail after stock moved, before the journal exists
    const je = await postJournal(tx, {
      orgId: po.org_id,
      branchId: po.branch_id,
      sourceType: 'goods_receipt',
      sourceId: gr[0].id,
      memo: `${number} for ${po.number}`,
      idempotencyKey: `grn:${gr[0].id}`,
      createdBy: who.actorId,
      lines: [{ account: ACC.inventory, debit: total }, { account: ACC.grni, credit: total }],
    });
    const status = await refreshPoStatus(tx, po.id, po.status);
    await recordAudit(tx, who, { action: 'grn.posted', entityType: 'goods_receipt', entityId: gr[0].id, branchId: po.branch_id, after: { number, total, journal: je.number, poStatus: status } });
    return { ...gr[0], journal: je, poStatus: status, replayed: false };
  };
  return db ? run(db) : withTransaction(run);
}

/**
 * Compensation for a receipt: stock out at the receipt's own cost + reversing journal. Refused once any
 * of its quantity has been invoiced (reverse the invoice first) or if the stock was already issued.
 */
export async function reverseGoodsReceipt(scope: Scope, who: Actor, grId: string, reason: string, db?: Db) {
  const run = async (tx: Db) => {
    const { rows } = await tx.query(`SELECT g.*, po.org_id, po.branch_id, po.status AS po_status FROM goods_receipts g JOIN purchase_orders po ON po.id = g.po_id WHERE g.id = $1 FOR UPDATE OF g`, [grId]);
    assertBranch(scope, rows[0], 'Goods receipt');
    const gr = rows[0];
    if (gr.status === 'reversed') return { id: grId, status: 'reversed', replayed: true };
    await getPo(tx, scope, gr.po_id, true);
    const { rows: lines } = await tx.query(`SELECT gl.*, pl.item_id, pl.received_qty, pl.invoiced_qty FROM gr_lines gl JOIN po_lines pl ON pl.id = gl.po_line_id WHERE gl.gr_id = $1`, [grId]);
    for (const l of lines) {
      if (Number(l.received_qty) - Number(l.qty) < Number(l.invoiced_qty))
        throw conflict('RECEIPT_INVOICED', 'This receipt has been invoiced; cancel or credit the invoice first.');
      await tx.query(`UPDATE po_lines SET received_qty = received_qty - $2 WHERE id = $1`, [l.po_line_id, l.qty]);
      await issueStock(tx, { itemId: l.item_id, warehouseId: gr.warehouse_id, qty: Number(l.qty), valueCents: Math.round(Number(l.qty) * Number(l.unit_cost_cents)), movement: 'receipt_reversal', sourceType: 'goods_receipt', sourceId: grId, key: `grn-rev:${grId}:${l.po_line_id}`, userId: who.actorId });
    }
    const je = await tx.query(`SELECT id FROM journal_entries WHERE idempotency_key = $1`, [`grn:${grId}`]);
    if (je.rows[0]) await reverseJournal(tx, je.rows[0].id, reason, who.actorId);
    await tx.query(`UPDATE goods_receipts SET status = 'reversed', reversed_at = now(), reversal_reason = $2 WHERE id = $1`, [grId, reason]);
    const status = await refreshPoStatus(tx, gr.po_id, gr.po_status);
    await recordAudit(tx, who, { action: 'grn.reversed', entityType: 'goods_receipt', entityId: grId, branchId: gr.branch_id, after: { reason, poStatus: status } });
    return { id: grId, status: 'reversed', poStatus: status, replayed: false };
  };
  return db ? run(db) : withTransaction(run);
}

/** Stock count adjustment, posted to the stock-adjustment expense account. */
export async function adjustStock(scope: Scope, who: Actor, input: { itemId: string; warehouseId: string; qtyChange: number; unitCostCents?: number; reason: string; idempotencyKey: string }) {
  return withTransaction(async (tx) => {
    await assertWarehouse(tx, scope, input.warehouseId);
    const item = await tx.query(`SELECT id, org_id FROM items WHERE id = $1`, [input.itemId]);
    if (!item.rows[0] || item.rows[0].org_id !== scope.orgId) throw notFound('Item');
    const w = await tx.query(`SELECT branch_id FROM warehouses WHERE id = $1`, [input.warehouseId]);
    const key = `adj:${input.idempotencyKey}`;
    let value: number;
    if (input.qtyChange > 0) {
      if (!input.unitCostCents) throw unprocessable('COST_REQUIRED', 'A unit cost is needed to add stock.');
      value = await receiveStock(tx, { itemId: input.itemId, warehouseId: input.warehouseId, qty: input.qtyChange, valueCents: Math.round(input.qtyChange * input.unitCostCents), movement: 'adjustment', sourceType: 'adjustment', sourceId: input.itemId, key, userId: who.actorId });
    } else {
      value = await issueStock(tx, { itemId: input.itemId, warehouseId: input.warehouseId, qty: -input.qtyChange, movement: 'adjustment', sourceType: 'adjustment', sourceId: input.itemId, key, userId: who.actorId });
    }
    const gain = input.qtyChange > 0;
    const je = await postJournal(tx, {
      orgId: scope.orgId, branchId: w.rows[0].branch_id, sourceType: 'adjustment', sourceId: input.itemId, memo: `Stock adjustment: ${input.reason}`, idempotencyKey: key, createdBy: who.actorId,
      lines: gain ? [{ account: ACC.inventory, debit: value }, { account: ACC.stockAdjustment, credit: value }] : [{ account: ACC.stockAdjustment, debit: value }, { account: ACC.inventory, credit: value }],
    });
    await recordAudit(tx, who, { action: 'stock.adjusted', entityType: 'item', entityId: input.itemId, branchId: w.rows[0].branch_id, after: { ...input, value, journal: je.number } });
    return { valueCents: value, journal: je };
  });
}
