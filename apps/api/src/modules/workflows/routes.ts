import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { actor } from '../../lib/context.js';
import { notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { idParams, isoDate, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { runPurchaseToPay } from './p2p.js';

export const workflowRoutes = Router();
const p2pSchema = z.object({
  poId: uuid,
  invoiceNumber: z.string().trim().min(1).max(40),
  invoiceDate: isoDate,
  pay: z.boolean().default(true),
  paymentReference: z.string().max(40).optional(),
  priceOverrides: z.record(z.string().uuid(), z.number().int().positive()).optional(),
});

/** Capstone: runs receive -> invoice/match -> pay with compensation. X-Inject-Fault names a failure point (test/local only). */
workflowRoutes.post('/purchase-to-pay', requirePermission('workflows:run'), validate({ body: p2pSchema }), async (req, res) => {
  sendData(res, await runPurchaseToPay(req.scope!, actor(req), req.valid.body as z.infer<typeof p2pSchema>, req.header('x-inject-fault')), 201);
});
workflowRoutes.get('/runs', requirePermission('workflows:run'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT r.id, r.kind, r.status, r.steps, r.error, r.started_at, r.finished_at, po.number AS po_number FROM workflow_runs r JOIN purchase_orders po ON po.id = r.po_id
      WHERE po.org_id = $1 AND ($2::uuid IS NULL OR po.branch_id = $2) ORDER BY r.started_at DESC LIMIT 50`,
    [req.scope!.orgId, req.scope!.branchId],
  );
  sendData(res, rows);
});
workflowRoutes.get('/runs/:id', requirePermission('workflows:run'), validate({ params: idParams }), async (req, res) => {
  const { rows } = await pool.query(`SELECT r.*, po.org_id FROM workflow_runs r JOIN purchase_orders po ON po.id = r.po_id WHERE r.id = $1`, [(req.valid.params as { id: string }).id]);
  if (!rows[0] || rows[0].org_id !== req.scope!.orgId) throw notFound('Workflow run');
  sendData(res, rows[0]);
});
