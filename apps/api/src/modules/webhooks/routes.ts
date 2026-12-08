import { Router } from 'express';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { hmacSha256, safeEqual } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { webhookEvents } from '../../lib/metrics.js';
import { queueNotification } from '../../lib/notify.js';

/**
 * Vendor-portal webhooks. Signature (HMAC-SHA256 over "<t>.<raw body>", 5-minute tolerance) is checked on
 * the raw bytes; events are de-duplicated by id (the portal delivers at least once, often twice), and
 * applying an event is idempotent, so redeliveries and out-of-order events cannot double-apply.
 */
export const webhookRoutes = Router();

export function verifySignature(header: string | undefined, raw: Buffer, secret: string, now = Date.now()) {
  const parts = Object.fromEntries((header ?? '').split(',').map((p) => p.split('=') as [string, string]));
  const ts = Number(parts.t);
  if (!ts || !parts.v1 || Math.abs(now / 1000 - ts) > 300) return false;
  return safeEqual(hmacSha256(secret, Buffer.concat([Buffer.from(`${ts}.`), raw])), parts.v1);
}

webhookRoutes.post('/vendor', async (req, res) => {
  const raw = req.body as Buffer;
  if (!Buffer.isBuffer(raw) || !verifySignature(req.header('x-vendor-signature'), raw, env.VENDOR_WEBHOOK_SECRET)) {
    webhookEvents.inc({ provider: 'vendor', outcome: 'rejected' });
    throw new AppError(401, 'INVALID_SIGNATURE', 'The webhook signature is not valid.');
  }
  const event = JSON.parse(raw.toString('utf8')) as { id: string; type: string; data: { poId: string; vendorReference?: string; reason?: string } };
  const outcome = await withTransaction(async (tx) => {
    const ins = await tx.query(
      `INSERT INTO webhook_events (provider, event_id, event_type, payload) VALUES ('vendor', $1, $2, $3)
       ON CONFLICT (provider, event_id) DO UPDATE SET deliveries = webhook_events.deliveries + 1 RETURNING deliveries`,
      [event.id, event.type, JSON.stringify(event)],
    );
    if (ins.rows[0].deliveries > 1) return 'duplicate';
    const { rows } = await tx.query(`SELECT id, number, created_by, vendor_ack, branch_id FROM purchase_orders WHERE id = $1 FOR UPDATE`, [event.data.poId]);
    const po = rows[0];
    let result = 'ignored';
    if (po && event.type === 'po.acknowledged' && po.vendor_ack !== 'acknowledged') {
      await tx.query(`UPDATE purchase_orders SET vendor_ack = 'acknowledged', vendor_ref = $2, updated_at = now() WHERE id = $1`, [po.id, event.data.vendorReference ?? null]);
      result = 'applied';
    } else if (po && event.type === 'po.rejected' && po.vendor_ack !== 'acknowledged') {
      await tx.query(`UPDATE purchase_orders SET vendor_ack = 'failed', updated_at = now() WHERE id = $1`, [po.id]);
      await queueNotification(tx, { userId: po.created_by, template: 'po.vendor_rejected', subject: `Vendor rejected ${po.number}`, body: `The vendor could not accept ${po.number}: ${event.data.reason ?? 'no reason given'}.`, dedupeKey: `vendor-rejected:${po.id}` });
      result = 'applied';
    }
    if (result === 'applied') await recordAudit(tx, { actorId: null, actorRole: 'system' }, { action: `vendor.${event.type}`, entityType: 'purchase_order', entityId: po.id, branchId: po.branch_id, after: event.data });
    await tx.query(`UPDATE webhook_events SET outcome = $3 WHERE provider = 'vendor' AND event_id = $1 AND $2 = $2`, [event.id, event.type, result]);
    return result;
  });
  webhookEvents.inc({ provider: 'vendor', outcome });
  res.json({ received: true, outcome });
});
