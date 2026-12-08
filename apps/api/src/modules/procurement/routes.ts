import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { actor } from '../../lib/context.js';
import { sendData } from '../../lib/http.js';
import { sendList } from '../../lib/list.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { scopeSql } from '../../lib/scope.js';
import { idParams, reason, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { approvalInbox, cancelPo, createPo, decideApproval, poDetail, submitPo } from './service.js';

export const poSchema = z.object({
  vendorId: uuid,
  warehouseId: uuid,
  departmentId: uuid,
  notes: z.string().max(500).optional(),
  lines: z
    .array(z.object({ itemId: uuid, qty: z.number().positive().max(1_000_000), unitPriceCents: z.number().int().positive().max(1e10) }))
    .min(1)
    .max(100),
});
const statuses = ['draft', 'pending_approval', 'approved', 'rejected', 'partially_received', 'received', 'closed', 'cancelled'] as const;

export const procurementRoutes = Router();

procurementRoutes.get('/purchase-orders', requirePermission('po:read'), validate({ query: pageQuerySchema.extend({ status: z.enum(statuses).optional(), vendorId: uuid.optional() }) }), async (req, res) => {
  const q = req.valid.query as { limit: number; cursor?: string; status?: string; vendorId?: string };
  const s = scopeSql(req.scope!, 'po', 1);
  await sendList(
    res,
    pool,
    `SELECT po.id, po.number, po.status, po.total_cents, po.vendor_ack, po.created_at, v.name AS vendor_name, b.code AS branch, d.name AS department
       FROM purchase_orders po JOIN vendors v ON v.id = po.vendor_id JOIN branches b ON b.id = po.branch_id JOIN departments d ON d.id = po.department_id
      WHERE ${s.sql} AND ($3::text IS NULL OR po.status = $3) AND ($4::uuid IS NULL OR po.vendor_id = $4)`,
    [...s.params, q.status ?? null, q.vendorId ?? null],
    'po',
    q,
  );
});
procurementRoutes.get('/purchase-orders/:id', requirePermission('po:read'), validate({ params: idParams }), async (req, res) => {
  const po = await poDetail(pool, req.scope!, (req.valid.params as { id: string }).id);
  res.setHeader('ETag', `"${po.version}"`);
  sendData(res, po);
});
procurementRoutes.post('/purchase-orders', requirePermission('po:create'), idempotent, validate({ body: poSchema }), async (req, res) => {
  sendData(res, await createPo(req.scope!, actor(req), req.valid.body as z.infer<typeof poSchema>), 201);
});
procurementRoutes.post('/purchase-orders/:id/submit', requirePermission('po:create'), validate({ params: idParams }), async (req, res) => {
  sendData(res, await submitPo(req.scope!, actor(req), (req.valid.params as { id: string }).id, req.header('if-match')));
});
procurementRoutes.post('/purchase-orders/:id/cancel', requirePermission('po:create'), validate({ params: idParams, body: z.object({ reason }) }), async (req, res) => {
  sendData(res, await cancelPo(req.scope!, actor(req), (req.valid.params as { id: string }).id, (req.valid.body as { reason: string }).reason));
});

procurementRoutes.get('/approvals', requirePermission('approvals:decide'), async (req, res) => {
  sendData(res, await approvalInbox(pool, req.scope!));
});
procurementRoutes.post(
  '/approvals/:id/decision',
  requirePermission('approvals:decide'),
  validate({ params: idParams, body: z.object({ decision: z.enum(['approved', 'rejected']), comment: z.string().trim().max(300).optional() }) }),
  async (req, res) => {
    const b = req.valid.body as { decision: 'approved' | 'rejected'; comment?: string };
    if (b.decision === 'rejected' && !b.comment) return void res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Give a reason for rejecting.', fields: { comment: ['Required when rejecting.'] }, requestId: req.requestId } });
    sendData(res, await decideApproval(req.scope!, actor(req), (req.valid.params as { id: string }).id, b.decision, b.comment));
  },
);
