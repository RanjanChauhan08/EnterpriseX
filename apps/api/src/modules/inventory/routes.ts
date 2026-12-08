import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { actor } from '../../lib/context.js';
import { unprocessable } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { sendList } from '../../lib/list.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { assertWarehouse } from '../../lib/scope.js';
import { idParams, reason, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { adjustStock, postGoodsReceipt, reverseGoodsReceipt } from './service.js';

export const inventoryRoutes = Router();
const needKey = (k?: string) => {
  if (!k || k.length < 8 || k.length > 100) throw unprocessable('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header (8-100 characters).');
  return k;
};
const grnSchema = z.object({
  poId: uuid,
  deliveryNote: z.string().max(200).optional(),
  lines: z.array(z.object({ poLineId: uuid, qty: z.number().positive() })).min(1).max(100).refine((l) => new Set(l.map((x) => x.poLineId)).size === l.length, 'Each PO line once.'),
});

inventoryRoutes.post('/goods-receipts', requirePermission('grn:post'), validate({ body: grnSchema }), async (req, res) => {
  const out = await postGoodsReceipt(req.scope!, actor(req), { ...(req.valid.body as z.infer<typeof grnSchema>), idempotencyKey: needKey(req.header('idempotency-key')) }, req.header('x-inject-fault'));
  sendData(res, out, out.replayed ? 200 : 201);
});
inventoryRoutes.post('/goods-receipts/:id/reverse', requirePermission('grn:reverse'), validate({ params: idParams, body: z.object({ reason }) }), async (req, res) => {
  sendData(res, await reverseGoodsReceipt(req.scope!, actor(req), (req.valid.params as { id: string }).id, (req.valid.body as { reason: string }).reason));
});
inventoryRoutes.get('/goods-receipts', requirePermission('po:read'), validate({ query: pageQuerySchema }), async (req, res) => {
  const q = req.valid.query as { limit: number; cursor?: string };
  await sendList(
    res,
    pool,
    `SELECT g.id, g.number, g.status, g.total_cents, g.received_at, po.number AS po_number, w.code AS warehouse
       FROM goods_receipts g JOIN purchase_orders po ON po.id = g.po_id JOIN warehouses w ON w.id = g.warehouse_id
      WHERE po.org_id = $1 AND ($2::uuid IS NULL OR po.branch_id = $2)`,
    [req.scope!.orgId, req.scope!.branchId],
    'g',
    q,
  );
});
inventoryRoutes.get('/stock', requirePermission('stock:read'), validate({ query: z.object({ warehouseId: uuid.optional(), lowOnly: z.enum(['true', 'false']).optional() }) }), async (req, res) => {
  const q = req.valid.query as { warehouseId?: string; lowOnly?: string };
  const sc = req.scope!;
  const { rows } = await pool.query(
    `SELECT i.id AS item_id, i.sku, i.name, w.id AS warehouse_id, w.code AS warehouse, coalesce(s.qty, 0)::float AS qty, coalesce(s.value_cents, 0)::bigint AS value_cents, i.reorder_level
       FROM items i CROSS JOIN warehouses w JOIN branches b ON b.id = w.branch_id
       LEFT JOIN stock_levels s ON s.item_id = i.id AND s.warehouse_id = w.id
      WHERE i.org_id = $1 AND b.org_id = $1 AND ($2::uuid IS NULL OR w.branch_id = $2) AND ($3::uuid IS NULL OR w.id = $3)
        AND ($4::uuid[] IS NULL OR w.id = ANY($4)) AND ($5 = false OR coalesce(s.qty, 0) <= i.reorder_level)
      ORDER BY i.sku, w.code`,
    [sc.orgId, sc.branchId, q.warehouseId ?? null, sc.role === 'warehouse_operator' ? sc.warehouseIds : null, q.lowOnly === 'true'],
  );
  sendData(res, rows);
});
inventoryRoutes.get('/stock/ledger', requirePermission('stock:read'), validate({ query: pageQuerySchema.extend({ itemId: uuid.optional(), warehouseId: uuid.optional() }) }), async (req, res) => {
  const q = req.valid.query as { limit: number; cursor?: string; itemId?: string; warehouseId?: string };
  if (q.warehouseId) await assertWarehouse(pool, { ...req.scope!, role: 'sales_user' }, q.warehouseId);
  await sendList(
    res,
    pool,
    `SELECT sl.id, sl.movement, sl.qty::float, sl.value_cents, sl.source_type, sl.source_id, sl.created_at, i.sku, w.code AS warehouse
       FROM stock_ledger sl JOIN items i ON i.id = sl.item_id JOIN warehouses w ON w.id = sl.warehouse_id
      WHERE i.org_id = $1 AND ($2::uuid IS NULL OR w.branch_id = $2) AND ($3::uuid IS NULL OR sl.item_id = $3) AND ($4::uuid IS NULL OR sl.warehouse_id = $4)`,
    [req.scope!.orgId, req.scope!.branchId, q.itemId ?? null, q.warehouseId ?? null],
    'sl',
    q,
  );
});
const adjSchema = z.object({ itemId: uuid, warehouseId: uuid, qtyChange: z.number().refine((n) => n !== 0, 'Cannot be zero.'), unitCostCents: z.number().int().positive().optional(), reason });
inventoryRoutes.post('/stock/adjustments', requirePermission('stock:adjust'), validate({ body: adjSchema }), async (req, res) => {
  sendData(res, await adjustStock(req.scope!, actor(req), { ...(req.valid.body as z.infer<typeof adjSchema>), idempotencyKey: needKey(req.header('idempotency-key')) }), 201);
});
