import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { actor } from '../../lib/context.js';
import { notFound, unprocessable } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { sendList } from '../../lib/list.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { scopeSql } from '../../lib/scope.js';
import { idParams, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { createSalesOrder, deliverSalesOrder, invoiceSalesOrder, recordReceipt } from './service.js';

export const salesRoutes = Router();
const key = (k?: string) => {
  if (!k || k.length < 8 || k.length > 100) throw unprocessable('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (8-100 characters).');
  return k;
};
const soSchema = z.object({
  customerId: uuid,
  warehouseId: uuid,
  lines: z.array(z.object({ itemId: uuid, qty: z.number().positive(), unitPriceCents: z.number().int().positive().optional() })).min(1).max(100),
});

salesRoutes.get('/sales-orders', requirePermission('so:read'), validate({ query: pageQuerySchema.extend({ status: z.string().max(20).optional() }) }), async (req, res) => {
  const q = req.valid.query as { limit: number; cursor?: string; status?: string };
  const s = scopeSql(req.scope!, 'so', 1);
  await sendList(
    res,
    pool,
    `SELECT so.id, so.number, so.status, so.total_cents, so.cogs_cents, so.created_at, c.name AS customer_name, w.code AS warehouse, ci.id AS invoice_id, ci.number AS invoice_number
       FROM sales_orders so JOIN customers c ON c.id = so.customer_id JOIN warehouses w ON w.id = so.warehouse_id LEFT JOIN customer_invoices ci ON ci.so_id = so.id
      WHERE ${s.sql} AND ($3::text IS NULL OR so.status = $3)`,
    [...s.params, q.status ?? null],
    'so',
    q,
  );
});
salesRoutes.get('/sales-orders/:id', requirePermission('so:read'), validate({ params: idParams }), async (req, res) => {
  const { id } = req.valid.params as { id: string };
  const { rows } = await pool.query(`SELECT so.*, c.name AS customer_name FROM sales_orders so JOIN customers c ON c.id = so.customer_id WHERE so.id = $1`, [id]);
  const so = rows[0];
  if (!so || so.org_id !== req.scope!.orgId || (req.scope!.branchId && so.branch_id !== req.scope!.branchId)) throw notFound('Sales order');
  const [lines, invoice] = await Promise.all([
    pool.query(`SELECT l.*, i.sku, i.name FROM so_lines l JOIN items i ON i.id = l.item_id WHERE so_id = $1`, [id]),
    pool.query(`SELECT * FROM customer_invoices WHERE so_id = $1`, [id]),
  ]);
  sendData(res, { ...so, lines: lines.rows, invoice: invoice.rows[0] ?? null });
});
salesRoutes.post('/sales-orders', requirePermission('so:create'), validate({ body: soSchema }), async (req, res) => {
  const out = await createSalesOrder(req.scope!, actor(req), { ...(req.valid.body as z.infer<typeof soSchema>), idempotencyKey: key(req.header('idempotency-key')) });
  sendData(res, out, out.replayed ? 200 : 201);
});
salesRoutes.post('/sales-orders/:id/deliver', requirePermission('so:deliver'), validate({ params: idParams }), async (req, res) => {
  sendData(res, await deliverSalesOrder(req.scope!, actor(req), (req.valid.params as { id: string }).id));
});
salesRoutes.post('/sales-orders/:id/invoice', requirePermission('ar:invoice'), validate({ params: idParams }), async (req, res) => {
  sendData(res, await invoiceSalesOrder(req.scope!, actor(req), (req.valid.params as { id: string }).id), 201);
});
const rcptSchema = z.object({ amountCents: z.number().int().positive(), method: z.enum(['bank_transfer', 'cheque', 'upi']), reference: z.string().trim().min(3).max(40) });
salesRoutes.post('/customer-invoices/:id/receipts', requirePermission('receipts:record'), validate({ params: idParams, body: rcptSchema }), async (req, res) => {
  const out = await recordReceipt(req.scope!, actor(req), (req.valid.params as { id: string }).id, { ...(req.valid.body as z.infer<typeof rcptSchema>), idempotencyKey: key(req.header('idempotency-key')) });
  sendData(res, out, out.replayed ? 200 : 201);
});
