import { env } from '../../config/env.js';
import { withTransaction } from '../../db/tx.js';
import type { Db } from '../../db/pool.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { docNumber, totals } from '../../lib/erp.js';
import { conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { queueNotification } from '../../lib/notify.js';
import { emit } from '../../lib/outbox.js';
import { assertBranch, assertWarehouse, type Scope } from '../../lib/scope.js';
import { assertTransition, assertVersion, PURCHASE_ORDER } from '../../lib/state.js';

export interface PoInput {
  vendorId: string;
  warehouseId: string;
  departmentId: string;
  notes?: string;
  lines: { itemId: string; qty: number; unitPriceCents: number }[];
}

export async function getPo(db: Db, scope: Scope, id: string, lock = false) {
  const { rows } = await db.query(`SELECT * FROM purchase_orders WHERE id = $1 ${lock ? 'FOR UPDATE' : ''}`, [id]);
  assertBranch(scope, rows[0], 'Purchase order');
  return rows[0];
}

export async function poDetail(db: Db, scope: Scope, id: string) {
  const po = await getPo(db, scope, id);
  const [lines, approvals, receipts, invoices] = await Promise.all([
    db.query(
      `SELECT l.*, i.sku, i.name AS item_name FROM po_lines l JOIN items i ON i.id = l.item_id WHERE po_id = $1 ORDER BY line_no`,
      [id],
    ),
    db.query(`SELECT a.*, u.full_name AS decided_by_name FROM approvals a LEFT JOIN users u ON u.id = a.decided_by
               WHERE entity_type = 'purchase_order' AND entity_id = $1 ORDER BY step`, [id]),
    db.query(`SELECT id, number, status, total_cents, received_at FROM goods_receipts WHERE po_id = $1 ORDER BY received_at`, [id]),
    db.query(`SELECT id, invoice_number, status, total_cents FROM vendor_invoices WHERE po_id = $1 ORDER BY created_at`, [id]),
  ]);
  return { ...po, lines: lines.rows, approvals: approvals.rows, receipts: receipts.rows, invoices: invoices.rows };
}

export async function createPo(scope: Scope, who: Actor, input: PoInput, db?: Db) {
  const run = async (tx: Db) => {
    const v = await tx.query(`SELECT id, org_id, status FROM vendors WHERE id = $1`, [input.vendorId]);
    if (!v.rows[0] || v.rows[0].org_id !== scope.orgId) throw notFound('Vendor');
    if (v.rows[0].status !== 'active') throw unprocessable('VENDOR_BLOCKED', 'This vendor is blocked for new orders.');
    await assertWarehouse(tx, { ...scope, role: 'procurement_officer' }, input.warehouseId);
    const d = await tx.query(`SELECT d.id, d.branch_id, b.org_id FROM departments d JOIN branches b ON b.id = d.branch_id WHERE d.id = $1`, [
      input.departmentId,
    ]);
    assertBranch(scope, d.rows[0], 'Department');
    const w = await tx.query('SELECT branch_id FROM warehouses WHERE id = $1', [input.warehouseId]);
    if (w.rows[0].branch_id !== d.rows[0].branch_id) throw unprocessable('BRANCH_MISMATCH', 'The warehouse must belong to the department’s branch.');
    const items = await tx.query(`SELECT id, tax_rate_bps FROM items WHERE org_id = $1 AND id = ANY($2::uuid[])`, [
      scope.orgId,
      input.lines.map((l) => l.itemId),
    ]);
    const rate = new Map(items.rows.map((r) => [r.id, r.tax_rate_bps as number]));
    if (input.lines.some((l) => !rate.has(l.itemId))) throw notFound('Item');
    const lines = input.lines.map((l) => ({ ...l, taxRateBps: rate.get(l.itemId)! }));
    const t = totals(lines);
    const number = await docNumber(tx, 'PO');
    const { rows } = await tx.query(
      `INSERT INTO purchase_orders (org_id, branch_id, department_id, vendor_id, warehouse_id, number, subtotal_cents, tax_cents, total_cents, notes, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
      [scope.orgId, d.rows[0].branch_id, input.departmentId, input.vendorId, input.warehouseId, number, t.subtotal, t.tax, t.total, input.notes ?? null, who.actorId],
    );
    let n = 0;
    for (const l of lines)
      await tx.query(`INSERT INTO po_lines (po_id, line_no, item_id, qty, unit_price_cents, tax_rate_bps) VALUES ($1,$2,$3,$4,$5,$6)`, [
        rows[0].id,
        ++n,
        l.itemId,
        l.qty,
        l.unitPriceCents,
        l.taxRateBps,
      ]);
    await recordAudit(tx, who, { action: 'po.created', entityType: 'purchase_order', entityId: rows[0].id, branchId: rows[0].branch_id, after: { number, total: t.total } });
    return rows[0];
  };
  return db ? run(db) : withTransaction(run);
}

/**
 * Submits a draft for approval. The chain depends on the amount: the department manager always; the
 * finance officer too at or above DUAL_APPROVAL_FROM_CENTS.
 */
export async function submitPo(scope: Scope, who: Actor, id: string, ifMatch?: string, db?: Db) {
  const run = async (tx: Db) => {
    const po = await getPo(tx, scope, id, true);
    assertVersion(ifMatch, po.version);
    if (po.created_by !== who.actorId && who.role !== 'procurement_officer') throw forbidden();
    assertTransition(PURCHASE_ORDER, 'purchase order', po.status, 'pending_approval');
    const steps = ['department_manager', ...(Number(po.total_cents) >= env.DUAL_APPROVAL_FROM_CENTS ? ['finance_officer'] : [])];
    for (const [i, role] of steps.entries())
      await tx.query(`INSERT INTO approvals (entity_type, entity_id, step, approver_role, amount_cents) VALUES ('purchase_order',$1,$2,$3,$4)`, [
        id,
        i + 1,
        role,
        po.total_cents,
      ]);
    const { rows } = await tx.query(
      `UPDATE purchase_orders SET status = 'pending_approval', version = version + 1, updated_at = now() WHERE id = $1 RETURNING *`,
      [id],
    );
    await emit(tx, 'approval.requested', { entityType: 'purchase_order', entityId: id, role: steps[0] });
    await recordAudit(tx, who, { action: 'po.submitted', entityType: 'purchase_order', entityId: id, branchId: po.branch_id, after: { steps } });
    return rows[0];
  };
  return db ? run(db) : withTransaction(run);
}

/**
 * Decides the current approval step. Segregation of duties: the requester can never approve their own
 * PO; the approver needs the step's role, a limit covering the amount, and scope over the branch (a
 * department manager only their own department).
 */
export async function decideApproval(scope: Scope, who: Actor, approvalId: string, decision: 'approved' | 'rejected', comment?: string) {
  return withTransaction(async (tx) => {
    const { rows: a } = await tx.query(`SELECT * FROM approvals WHERE id = $1 FOR UPDATE`, [approvalId]);
    if (!a[0]) throw notFound('Approval');
    const ap = a[0];
    if (ap.entity_type !== 'purchase_order') throw unprocessable('UNSUPPORTED', 'Only purchase-order approvals are decided here.');
    const po = await getPo(tx, scope, ap.entity_id, true);
    if (ap.decision) throw conflict('ALREADY_DECIDED', 'This approval step has already been decided.');
    const pending = await tx.query(`SELECT min(step) AS step FROM approvals WHERE entity_type = $1 AND entity_id = $2 AND decision IS NULL`, [
      ap.entity_type,
      ap.entity_id,
    ]);
    if (Number(pending.rows[0].step) !== ap.step) throw conflict('NOT_CURRENT_STEP', 'An earlier approval step is still pending.');
    if (scope.role !== ap.approver_role) throw forbidden('This step needs a different approver role.');
    if (po.created_by === who.actorId) throw forbidden('You cannot approve your own request.');
    if (scope.role === 'department_manager' && scope.departmentId !== po.department_id) throw forbidden('This purchase order belongs to another department.');
    if (decision === 'approved' && scope.approvalLimitCents < Number(ap.amount_cents))
      throw forbidden('The amount is above your approval limit.');
    await tx.query(`UPDATE approvals SET decision = $2, decided_by = $3, comment = $4, decided_at = now() WHERE id = $1`, [
      approvalId,
      decision,
      who.actorId,
      comment ?? null,
    ]);
    const remaining = await tx.query(`SELECT count(*)::int AS n, min(approver_role) AS next FROM approvals WHERE entity_type = 'purchase_order' AND entity_id = $1 AND decision IS NULL`, [po.id]);
    let status = po.status;
    if (decision === 'rejected') {
      assertTransition(PURCHASE_ORDER, 'purchase order', po.status, 'rejected');
      status = 'rejected';
      await tx.query(`UPDATE approvals SET decision = 'rejected', decided_by = $2, decided_at = now(), comment = 'closed: earlier step rejected' WHERE entity_type = 'purchase_order' AND entity_id = $1 AND decision IS NULL`, [po.id, who.actorId]);
      await emit(tx, 'po.rejected', { poId: po.id });
    } else if (remaining.rows[0].n === 0) {
      assertTransition(PURCHASE_ORDER, 'purchase order', po.status, 'approved');
      status = 'approved';
      await emit(tx, 'po.approved', { poId: po.id });
    } else {
      await emit(tx, 'approval.requested', { entityType: 'purchase_order', entityId: po.id, role: remaining.rows[0].next });
    }
    await tx.query(`UPDATE purchase_orders SET status = $2, vendor_ack = CASE WHEN $2 = 'approved' THEN 'pending' ELSE vendor_ack END, version = version + 1, updated_at = now() WHERE id = $1`, [po.id, status]);
    await recordAudit(tx, who, { action: `approval.${decision}`, entityType: 'purchase_order', entityId: po.id, branchId: po.branch_id, before: { status: po.status }, after: { status, step: ap.step, comment } });
    return { approvalId, decision, poStatus: status };
  });
}

export async function cancelPo(scope: Scope, who: Actor, id: string, reason: string) {
  return withTransaction(async (tx) => {
    const po = await getPo(tx, scope, id, true);
    const received = await tx.query(`SELECT coalesce(sum(received_qty),0)::numeric AS q FROM po_lines WHERE po_id = $1`, [id]);
    if (Number(received.rows[0].q) > 0) throw conflict('PO_HAS_RECEIPTS', 'Goods were received against this PO; reverse the receipts first.');
    assertTransition(PURCHASE_ORDER, 'purchase order', po.status, 'cancelled');
    await tx.query(`UPDATE purchase_orders SET status = 'cancelled', version = version + 1, updated_at = now() WHERE id = $1`, [id]);
    await recordAudit(tx, who, { action: 'po.cancelled', entityType: 'purchase_order', entityId: id, branchId: po.branch_id, after: { reason } });
    return { id, status: 'cancelled' };
  });
}

/** Approval inbox: pending steps the user could decide now (role + scope + current step). */
export async function approvalInbox(db: Db, scope: Scope) {
  const { rows } = await db.query(
    `SELECT a.id, a.entity_type, a.entity_id, a.step, a.amount_cents, a.created_at, po.number, po.status, po.department_id,
            v.name AS vendor_name, u.full_name AS requested_by, (a.amount_cents <= $3) AS within_limit
       FROM approvals a
       JOIN purchase_orders po ON po.id = a.entity_id AND a.entity_type = 'purchase_order'
       JOIN vendors v ON v.id = po.vendor_id JOIN users u ON u.id = po.created_by
      WHERE a.decision IS NULL AND a.approver_role = $1 AND po.org_id = $2
        AND ($4::uuid IS NULL OR po.branch_id = $4) AND ($5::uuid IS NULL OR po.department_id = $5)
        AND a.step = (SELECT min(step) FROM approvals x WHERE x.entity_id = a.entity_id AND x.decision IS NULL)
      ORDER BY a.created_at`,
    [scope.role, scope.orgId, scope.approvalLimitCents, scope.branchId, scope.role === 'department_manager' ? scope.departmentId : null],
  );
  return rows;
}

/** Outbox handler: notify the next approvers by email (sandbox). */
export async function notifyApprovers(entityId: string, role: string) {
  const { pool } = await import('../../db/pool.js');
  const { rows } = await pool.query(
    `SELECT u.id, po.number, po.total_cents FROM purchase_orders po
       JOIN users u ON u.org_id = po.org_id AND u.role = $2 AND u.disabled_at IS NULL
                   AND (u.branch_id IS NULL OR u.branch_id = po.branch_id)
                   AND ($2 <> 'department_manager' OR u.department_id = po.department_id)
      WHERE po.id = $1`,
    [entityId, role],
  );
  for (const r of rows)
    await withTransaction((tx) =>
      queueNotification(tx, {
        userId: r.id,
        template: 'approval.requested',
        subject: `Approval needed: ${r.number}`,
        body: `Purchase order ${r.number} (₹${(Number(r.total_cents) / 100).toFixed(2)}) is waiting for your approval.`,
        dedupeKey: `approval:${entityId}:${role}:${r.id}`,
      }),
    );
  return { notified: rows.length };
}
