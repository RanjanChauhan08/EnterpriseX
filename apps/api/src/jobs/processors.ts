import { UnrecoverableError } from 'bullmq';
import { pool } from '../db/pool.js';
import { withTransaction } from '../db/tx.js';
import { sendEmail } from '../lib/channels.js';
import { logger } from '../lib/logger.js';
import { notificationLag } from '../lib/metrics.js';
import { queueNotification } from '../lib/notify.js';
import { vendorPortal } from '../lib/providers.js';
import { reindex } from '../modules/ai/indexer.js';
import { integrityReport } from '../modules/finance/reports.js';
import { notifyApprovers } from '../modules/procurement/service.js';
import { recoverWorkflows } from '../modules/workflows/p2p.js';

/**
 * Sends one email. Idempotent: a row already sent is skipped, so a retried job or a duplicate dispatch
 * never emails anyone twice.
 */
export async function sendNotification(notificationId: string, attempt: number) {
  const { rows } = await pool.query<{ id: string; subject: string; body: string; status: string; created_at: Date; email: string }>(
    `SELECT n.id, n.subject, n.body, n.status, n.created_at, u.email FROM notifications n JOIN users u ON u.id = n.user_id WHERE n.id = $1`,
    [notificationId],
  );
  const n = rows[0];
  if (!n) throw new UnrecoverableError('notification not found');
  if (n.status === 'sent') return { skipped: true };
  try {
    const providerId = await sendEmail({ to: n.email, subject: n.subject, body: n.body });
    await pool.query(
      `UPDATE notifications SET status = 'sent', attempts = $2, provider_message_id = $3, sent_at = now(), last_error = NULL WHERE id = $1 AND status <> 'sent'`,
      [n.id, attempt, providerId],
    );
    notificationLag.observe((Date.now() - new Date(n.created_at).getTime()) / 1000);
    return { sent: true };
  } catch (err) {
    await pool.query('UPDATE notifications SET attempts = $2, last_error = $3 WHERE id = $1', [n.id, attempt, (err as Error).message.slice(0, 300)]);
    throw err;
  }
}

export async function markNotificationFailed(notificationId: string) {
  await pool.query(`UPDATE notifications SET status = 'failed' WHERE id = $1 AND status = 'queued'`, [notificationId]);
}

/** Sends an approved PO to the vendor portal. Retried by the job runner; the PO id is the idempotency key. */
export async function transmitPo(poId: string, attempt = 1, maxAttempts = 5) {
  const { rows } = await pool.query(
    `SELECT po.id, po.number, po.total_cents, po.vendor_ack, v.code AS vendor_code,
            (SELECT json_agg(json_build_object('sku', i.sku, 'qty', l.qty, 'unitPriceCents', l.unit_price_cents) ORDER BY l.line_no) FROM po_lines l JOIN items i ON i.id = l.item_id WHERE l.po_id = po.id) AS lines
       FROM purchase_orders po JOIN vendors v ON v.id = po.vendor_id WHERE po.id = $1`,
    [poId],
  );
  const po = rows[0];
  if (!po || po.vendor_ack === 'acknowledged') return { skipped: true };
  try {
    const out = await vendorPortal.sendPurchaseOrder({ id: po.id, number: po.number, vendorCode: po.vendor_code, totalCents: Number(po.total_cents), lines: po.lines });
    await pool.query(`UPDATE purchase_orders SET vendor_ref = coalesce(vendor_ref, $2) WHERE id = $1`, [poId, out.id]);
    return { sent: out.id };
  } catch (err) {
    if (attempt >= maxAttempts) await pool.query(`UPDATE purchase_orders SET vendor_ack = 'failed' WHERE id = $1 AND vendor_ack = 'pending'`, [poId]);
    throw err;
  }
}

async function notifyRole(orgSql: string, params: unknown[], template: string, subject: string, body: string, dedupe: string) {
  const { rows } = await pool.query(orgSql, params);
  for (const u of rows) await withTransaction((tx) => queueNotification(tx, { userId: u.id, template, subject, body, dedupeKey: `${dedupe}:${u.id}` }));
  return { notified: rows.length };
}

/** Domain events from the outbox. Each handler is safe to run more than once. */
export async function processEvent(type: string, data: Record<string, unknown>, attempt = 1, maxAttempts = 5) {
  switch (type) {
    case 'po.approved':
      await notifyRole(`SELECT created_by AS id FROM purchase_orders WHERE id = $1`, [data.poId], 'po.approved', 'Purchase order approved', 'Your purchase order was approved and sent to the vendor.', `po-approved:${data.poId}`);
      return transmitPo(String(data.poId), attempt, maxAttempts);
    case 'po.rejected':
      return notifyRole(`SELECT created_by AS id FROM purchase_orders WHERE id = $1`, [data.poId], 'po.rejected', 'Purchase order rejected', 'Your purchase order was rejected. See the approval comments.', `po-rejected:${data.poId}`);
    case 'approval.requested':
      return notifyApprovers(String(data.entityId), String(data.role));
    case 'invoice.exception':
      return notifyRole(
        `SELECT u.id FROM vendor_invoices vi JOIN users u ON u.org_id = vi.org_id AND u.role = 'finance_officer' AND u.disabled_at IS NULL WHERE vi.id = $1`,
        [data.invoiceId],
        'invoice.exception',
        'Vendor invoice needs review',
        'A vendor invoice did not match its purchase order and goods receipt.',
        `inv-exc:${data.invoiceId}`,
      );
    case 'ai.reindex':
      return reindex(data.orgId ? String(data.orgId) : undefined);
    default:
      return { ignored: type };
  }
}

/** Periodic jobs. All are idempotent and safe to run on several workers at once. */
export async function runMaintenance(name: string) {
  switch (name) {
    case 'recover-workflows':
      return recoverWorkflows(10);
    case 'retry-vendor-transmission': {
      const { rows } = await pool.query(`SELECT id FROM purchase_orders WHERE vendor_ack = 'pending' AND vendor_ref IS NULL AND updated_at < now() - interval '10 minutes' LIMIT 20`);
      for (const r of rows) await transmitPo(r.id).catch((err) => logger.warn({ poId: r.id, err: (err as Error).message }, 'vendor transmission retry failed'));
      return { retried: rows.length };
    }
    case 'ai-reindex':
      return reindex();
    case 'integrity-check': {
      const orgs = await pool.query('SELECT id FROM organizations');
      const failing = [];
      for (const o of orgs.rows) {
        const r = await integrityReport(pool, o.id);
        if (!r.ok) failing.push({ org: o.id, checks: r.checks.filter((c) => !c.ok).map((c) => c.id) });
      }
      if (failing.length) logger.error({ failing }, 'INTEGRITY CHECK FAILED');
      return { failing };
    }
    default:
      return { ignored: name };
  }
}

/** name -> interval in ms, used by both job runners. */
export const MAINTENANCE_SCHEDULE: Record<string, number> = {
  'recover-workflows': 300_000,
  'retry-vendor-transmission': 600_000,
  'ai-reindex': 900_000,
  'integrity-check': 3_600_000,
};
