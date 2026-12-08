import { withTransaction } from '../../db/tx.js';
import type { Db } from '../../db/pool.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { ACC, docNumber, totals } from '../../lib/erp.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { assertBranch, assertWarehouse, type Scope } from '../../lib/scope.js';
import { assertTransition, SALES_ORDER } from '../../lib/state.js';
import { postJournal } from '../finance/ledger.js';
import { issueStock } from '../inventory/stock.js';

async function getSo(tx: Db, scope: Scope, id: string) {
  const { rows } = await tx.query(`SELECT * FROM sales_orders WHERE id = $1 FOR UPDATE`, [id]);
  assertBranch(scope, rows[0], 'Sales order');
  return rows[0];
}

/** Confirms a sales order after credit and availability checks. Idempotent by key. */
export async function createSalesOrder(scope: Scope, who: Actor, input: { customerId: string; warehouseId: string; idempotencyKey: string; lines: { itemId: string; qty: number; unitPriceCents?: number }[] }) {
  return withTransaction(async (tx) => {
    const prior = await tx.query(`SELECT * FROM sales_orders WHERE idempotency_key = $1`, [input.idempotencyKey]);
    if (prior.rows[0]) return { ...prior.rows[0], replayed: true };
    const c = await tx.query(`SELECT * FROM customers WHERE id = $1`, [input.customerId]);
    if (!c.rows[0] || c.rows[0].org_id !== scope.orgId) throw notFound('Customer');
    await assertWarehouse(tx, { ...scope, role: 'sales_user' }, input.warehouseId);
    const w = await tx.query(`SELECT branch_id FROM warehouses WHERE id = $1`, [input.warehouseId]);
    const items = await tx.query(
      `SELECT i.id, i.tax_rate_bps, i.sale_price_cents, coalesce(s.qty, 0) AS on_hand FROM items i
         LEFT JOIN stock_levels s ON s.item_id = i.id AND s.warehouse_id = $3 WHERE i.org_id = $1 AND i.id = ANY($2::uuid[])`,
      [scope.orgId, input.lines.map((l) => l.itemId), input.warehouseId],
    );
    const byId = new Map(items.rows.map((r) => [r.id, r]));
    const lines = input.lines.map((l) => {
      const it = byId.get(l.itemId);
      if (!it) throw notFound('Item');
      if (Number(it.on_hand) < l.qty) throw unprocessable('INSUFFICIENT_STOCK', 'Not enough stock for this order.', { itemId: l.itemId, available: Number(it.on_hand) });
      return { ...l, unitPriceCents: l.unitPriceCents ?? Number(it.sale_price_cents), taxRateBps: it.tax_rate_bps as number };
    });
    const t = totals(lines);
    const exposure = await tx.query(`SELECT coalesce(sum(total_cents - paid_cents), 0) AS open FROM customer_invoices WHERE customer_id = $1 AND status <> 'paid'`, [input.customerId]);
    const limit = Number(c.rows[0].credit_limit_cents);
    if (limit > 0 && Number(exposure.rows[0].open) + t.total > limit)
      throw unprocessable('CREDIT_LIMIT', 'This order would exceed the customer’s credit limit.', { openCents: Number(exposure.rows[0].open), limitCents: limit });
    const number = await docNumber(tx, 'SO');
    const { rows } = await tx.query(
      `INSERT INTO sales_orders (org_id, branch_id, customer_id, warehouse_id, number, subtotal_cents, tax_cents, total_cents, idempotency_key, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [scope.orgId, w.rows[0].branch_id, input.customerId, input.warehouseId, number, t.subtotal, t.tax, t.total, input.idempotencyKey, who.actorId],
    );
    for (const l of lines)
      await tx.query(`INSERT INTO so_lines (so_id, item_id, qty, unit_price_cents, tax_rate_bps) VALUES ($1,$2,$3,$4,$5)`, [rows[0].id, l.itemId, l.qty, l.unitPriceCents, l.taxRateBps]);
    await recordAudit(tx, who, { action: 'so.created', entityType: 'sales_order', entityId: rows[0].id, branchId: rows[0].branch_id, after: { number, total: t.total } });
    return { ...rows[0], replayed: false };
  });
}

/** Delivery: stock out at moving-average cost + COGS journal, one transaction. */
export async function deliverSalesOrder(scope: Scope, who: Actor, id: string) {
  return withTransaction(async (tx) => {
    const so = await getSo(tx, scope, id);
    await assertWarehouse(tx, scope, so.warehouse_id);
    assertTransition(SALES_ORDER, 'sales order', so.status, 'delivered');
    const { rows: lines } = await tx.query(`SELECT * FROM so_lines WHERE so_id = $1`, [id]);
    let cogs = 0;
    for (const l of lines)
      cogs += await issueStock(tx, { itemId: l.item_id, warehouseId: so.warehouse_id, qty: Number(l.qty), sourceType: 'delivery', sourceId: id, key: `dlv:${l.id}`, userId: who.actorId });
    const je = await postJournal(tx, { orgId: so.org_id, branchId: so.branch_id, sourceType: 'delivery', sourceId: id, memo: `Delivery of ${so.number}`, idempotencyKey: `dlv:${id}`, createdBy: who.actorId, lines: [{ account: ACC.cogs, debit: cogs }, { account: ACC.inventory, credit: cogs }] });
    await tx.query(`UPDATE sales_orders SET status = 'delivered', cogs_cents = $2 WHERE id = $1`, [id, cogs]);
    await recordAudit(tx, who, { action: 'so.delivered', entityType: 'sales_order', entityId: id, branchId: so.branch_id, after: { cogs, journal: je.number } });
    return { id, status: 'delivered', cogsCents: cogs, journal: je };
  });
}

/** Customer invoice: Dr AR / Cr Revenue / Cr Output tax. One invoice per order (UNIQUE so_id). */
export async function invoiceSalesOrder(scope: Scope, who: Actor, id: string) {
  return withTransaction(async (tx) => {
    const so = await getSo(tx, scope, id);
    const existing = await tx.query(`SELECT * FROM customer_invoices WHERE so_id = $1`, [id]);
    if (existing.rows[0]) return { ...existing.rows[0], replayed: true };
    assertTransition(SALES_ORDER, 'sales order', so.status, 'invoiced');
    const number = await docNumber(tx, 'INV');
    const today = new Date().toISOString().slice(0, 10);
    const due = new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 10);
    const { rows } = await tx.query(
      `INSERT INTO customer_invoices (org_id, so_id, customer_id, number, invoice_date, due_date, subtotal_cents, tax_cents, total_cents) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
      [so.org_id, id, so.customer_id, number, today, due, so.subtotal_cents, so.tax_cents, so.total_cents],
    );
    const je = await postJournal(tx, { orgId: so.org_id, branchId: so.branch_id, sourceType: 'customer_invoice', sourceId: rows[0].id, memo: `Invoice ${number} for ${so.number}`, idempotencyKey: `cinv:${rows[0].id}`, createdBy: who.actorId,
      lines: [{ account: ACC.ar, debit: Number(so.total_cents) }, { account: ACC.revenue, credit: Number(so.subtotal_cents) }, { account: ACC.outputTax, credit: Number(so.tax_cents) }] });
    await tx.query(`UPDATE sales_orders SET status = 'invoiced' WHERE id = $1`, [id]);
    await recordAudit(tx, who, { action: 'so.invoiced', entityType: 'customer_invoice', entityId: rows[0].id, branchId: so.branch_id, after: { number, journal: je.number } });
    return { ...rows[0], journal: je, replayed: false };
  });
}

/** Customer receipt: Dr Bank / Cr AR. */
export async function recordReceipt(scope: Scope, who: Actor, invoiceId: string, p: { amountCents: number; method: string; reference: string; idempotencyKey: string }) {
  return withTransaction(async (tx) => {
    const prior = await tx.query(`SELECT * FROM payments WHERE idempotency_key = $1`, [p.idempotencyKey]);
    if (prior.rows[0]) return { ...prior.rows[0], replayed: true };
    const { rows } = await tx.query(`SELECT ci.*, so.branch_id, so.id AS so_id FROM customer_invoices ci JOIN sales_orders so ON so.id = ci.so_id WHERE ci.id = $1 FOR UPDATE OF ci`, [invoiceId]);
    assertBranch(scope, rows[0], 'Invoice');
    const inv = rows[0];
    const open = Number(inv.total_cents) - Number(inv.paid_cents);
    if (open === 0) throw conflict('INVOICE_PAID', 'This invoice is already paid.');
    if (p.amountCents > open) throw unprocessable('OVERPAYMENT', 'The amount is more than the open balance.', { openCents: open });
    const { rows: pay } = await tx.query(
      `INSERT INTO payments (org_id, direction, customer_invoice_id, amount_cents, payment_date, method, reference, idempotency_key, created_by) VALUES ($1,'incoming',$2,$3,current_date,$4,$5,$6,$7) RETURNING *`,
      [inv.org_id, invoiceId, p.amountCents, p.method, p.reference, p.idempotencyKey, who.actorId],
    );
    const je = await postJournal(tx, { orgId: inv.org_id, branchId: inv.branch_id, sourceType: 'receipt', sourceId: pay[0].id, memo: `Receipt ${p.reference} for ${inv.number}`, idempotencyKey: `rcpt:${pay[0].id}`, createdBy: who.actorId, lines: [{ account: ACC.bank, debit: p.amountCents }, { account: ACC.ar, credit: p.amountCents }] });
    const paid = p.amountCents === open;
    await tx.query(`UPDATE customer_invoices SET paid_cents = paid_cents + $2, status = $3 WHERE id = $1`, [invoiceId, p.amountCents, paid ? 'paid' : 'partially_paid']);
    if (paid) await tx.query(`UPDATE sales_orders SET status = 'paid' WHERE id = $1`, [inv.so_id]);
    await recordAudit(tx, who, { action: 'receipt.recorded', entityType: 'customer_invoice', entityId: invoiceId, branchId: inv.branch_id, after: { amount: p.amountCents, journal: je.number } });
    return { ...pay[0], journal: je, replayed: false };
  });
}
