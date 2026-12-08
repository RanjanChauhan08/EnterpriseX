/**
 * Purchase-to-pay saga (capstone). Stages run in their own transactions, each atomic on its own:
 *   receive (stock + GRNI journal) -> invoice & three-way match (AP journal) -> pay (bank journal).
 * After every committed stage the run records it (a checkpoint). If a later stage fails, the completed
 * stages are compensated in reverse order (void invoice, reverse receipt), so inventory and accounting
 * end either fully posted or fully undone, never half-way (INC-4, partial workflow completion).
 */
import { pool } from '../../db/pool.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { faultAt } from '../../lib/erp.js';
import { AppError, conflict } from '../../lib/errors.js';
import { logger } from '../../lib/logger.js';
import { workflowOutcomes } from '../../lib/metrics.js';
import type { Scope } from '../../lib/scope.js';
import { createVendorInvoice, payVendorInvoice, voidVendorInvoice } from '../ap/service.js';
import { postGoodsReceipt, reverseGoodsReceipt } from '../inventory/service.js';
import { getPo } from '../procurement/service.js';

export interface P2PInput {
  poId: string;
  invoiceNumber: string;
  invoiceDate: string;
  priceOverrides?: Record<string, number>; // poLineId -> invoiced unit price (to exercise the match)
  pay: boolean;
  paymentReference?: string;
}
type Step = { stage: 'receive' | 'invoice' | 'pay'; id: string; at: string };

async function record(runId: string, steps: Step[], status?: string, error?: string) {
  await pool.query(
    `UPDATE workflow_runs SET steps = $2, status = coalesce($3, status), error = coalesce($4, error), finished_at = CASE WHEN $3 IS NULL OR $3 = 'running' THEN NULL ELSE now() END WHERE id = $1`,
    [runId, JSON.stringify(steps), status ?? null, error ?? null],
  );
}

export async function compensate(scope: Scope, who: Actor, runId: string, steps: Step[], reason: string) {
  for (const s of [...steps].reverse()) {
    if (s.stage === 'invoice') await voidVendorInvoice(scope, who, s.id, `compensation: ${reason}`);
    if (s.stage === 'receive') await reverseGoodsReceipt(scope, who, s.id, `compensation: ${reason}`);
  }
  await record(runId, steps, 'compensated', reason);
  workflowOutcomes.inc({ kind: 'purchase_to_pay', outcome: 'compensated' });
}

export async function runPurchaseToPay(scope: Scope, who: Actor, input: P2PInput, fault?: string | null) {
  const po = await getPo(pool, scope, input.poId);
  if (!['approved', 'partially_received'].includes(po.status)) throw conflict('PO_NOT_RECEIVABLE', 'The purchase order must be approved first.');
  const running = await pool.query(`SELECT id FROM workflow_runs WHERE po_id = $1 AND status = 'running'`, [po.id]);
  if (running.rows[0]) throw conflict('WORKFLOW_RUNNING', 'A workflow is already running for this purchase order.', { runId: running.rows[0].id });
  const { rows } = await pool.query(`INSERT INTO workflow_runs (kind, po_id, started_by) VALUES ('purchase_to_pay', $1, $2) RETURNING id`, [po.id, who.actorId]);
  const runId: string = rows[0].id;
  const steps: Step[] = [];
  const at = () => new Date().toISOString();
  try {
    const { rows: lines } = await pool.query(`SELECT id, qty, received_qty, unit_price_cents FROM po_lines WHERE po_id = $1 ORDER BY line_no`, [po.id]);
    const open = lines.filter((l) => Number(l.qty) > Number(l.received_qty)).map((l) => ({ poLineId: l.id, qty: Number(l.qty) - Number(l.received_qty), price: Number(l.unit_price_cents) }));
    const grn = await postGoodsReceipt(scope, who, { poId: po.id, idempotencyKey: `p2p:${runId}:grn`, lines: open.map(({ poLineId, qty }) => ({ poLineId, qty })) }, fault);
    steps.push({ stage: 'receive', id: grn.id, at: at() });
    await record(runId, steps);
    faultAt('p2p.after_receipt', fault);

    const inv = await createVendorInvoice(scope, who, { poId: po.id, invoiceNumber: input.invoiceNumber, invoiceDate: input.invoiceDate, lines: open.map((l) => ({ poLineId: l.poLineId, qty: l.qty, unitPriceCents: input.priceOverrides?.[l.poLineId] ?? l.price })) }, fault);
    steps.push({ stage: 'invoice', id: inv.id, at: at() });
    await record(runId, steps);
    if (inv.status !== 'posted') throw new AppError(422, 'MATCH_EXCEPTION', 'The invoice did not match the PO and receipt.', { issues: inv.match_result?.issues });
    faultAt('p2p.after_invoice', fault);

    let payment = null;
    if (input.pay) {
      payment = await payVendorInvoice(scope, who, inv.id, { amountCents: Number(inv.total_cents), method: 'bank_transfer', reference: input.paymentReference ?? `P2P-${runId.slice(0, 8)}`, idempotencyKey: `p2p:${runId}:pay` }, fault);
      steps.push({ stage: 'pay', id: payment.id, at: at() });
    }
    await record(runId, steps, 'completed');
    workflowOutcomes.inc({ kind: 'purchase_to_pay', outcome: 'completed' });
    await recordAudit(pool, who, { action: 'workflow.completed', entityType: 'workflow_run', entityId: runId, branchId: po.branch_id, after: { steps } });
    return { runId, status: 'completed', steps, goodsReceipt: grn.number, invoiceId: inv.id, paymentId: payment?.id ?? null };
  } catch (err) {
    const reason = (err as Error).message;
    logger.warn({ runId, reason }, 'purchase-to-pay failed; compensating');
    try {
      await compensate(scope, who, runId, steps, reason);
    } catch (cerr) {
      // Compensation itself failed: leave the run 'failed' with its steps so recovery can finish it.
      await record(runId, steps, 'failed', `${reason}; compensation failed: ${(cerr as Error).message}`);
      workflowOutcomes.inc({ kind: 'purchase_to_pay', outcome: 'failed' });
    }
    await recordAudit(pool, who, { action: 'workflow.compensated', entityType: 'workflow_run', entityId: runId, branchId: po.branch_id, after: { steps, reason } });
    const status = (await pool.query('SELECT status FROM workflow_runs WHERE id = $1', [runId])).rows[0].status;
    throw new AppError(err instanceof AppError ? err.status : 500, 'WORKFLOW_FAILED', `Purchase-to-pay stopped: ${reason}`, { runId, status, cause: (err as AppError).code ?? 'ERROR', compensated: steps.map((s) => s.stage) });
  }
}

/** Maintenance: finishes compensation for runs left 'running'/'failed' by a crash. */
export async function recoverWorkflows(olderThanMinutes = 10) {
  const { rows } = await pool.query(
    `SELECT r.id, r.steps, r.started_by, u.role FROM workflow_runs r JOIN users u ON u.id = r.started_by
      WHERE r.status IN ('running','failed') AND r.started_at < now() - make_interval(mins => $1) LIMIT 20`,
    [olderThanMinutes],
  );
  const { loadScope } = await import('../../lib/scope.js');
  let recovered = 0;
  for (const r of rows) {
    const scope = await loadScope(pool, r.started_by);
    const who: Actor = { actorId: r.started_by, actorRole: r.role, role: r.role, sessionId: 'system', requestId: `recover-${r.id}` };
    try {
      await compensate(scope, who, r.id, r.steps, 'recovered after interruption');
      recovered++;
    } catch (err) {
      logger.error({ runId: r.id, err: (err as Error).message }, 'workflow recovery failed');
    }
  }
  return { recovered };
}
