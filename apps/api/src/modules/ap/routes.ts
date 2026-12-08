import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { actor } from '../../lib/context.js';
import { notFound, unprocessable } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { sendList } from '../../lib/list.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { storage } from '../../lib/providers.js';
import { idParams, isoDate, reason, uuid } from '../../lib/validation.js';
import { requirePermission, requireRecentReauth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { createVendorInvoice, payVendorInvoice, resolveException, voidVendorInvoice } from './service.js';

export const apRoutes = Router();
const invSchema = z.object({
  poId: uuid,
  invoiceNumber: z.string().trim().min(1).max(40).regex(/^[A-Za-z0-9/_-]+$/, 'Letters, digits, / _ - only.'),
  invoiceDate: isoDate,
  taxCents: z.number().int().min(0).optional(),
  documentKey: z.string().max(200).optional(),
  lines: z.array(z.object({ poLineId: uuid, qty: z.number().positive(), unitPriceCents: z.number().int().positive() })).min(1).max(100),
});
const paySchema = z.object({ amountCents: z.number().int().positive(), method: z.enum(['bank_transfer', 'cheque', 'upi']), reference: z.string().trim().min(3).max(40), paymentDate: isoDate.optional() });

apRoutes.get('/vendor-invoices', requirePermission('ap:invoice'), validate({ query: pageQuerySchema.extend({ status: z.string().max(20).optional() }) }), async (req, res) => {
  const q = req.valid.query as { limit: number; cursor?: string; status?: string };
  await sendList(
    res,
    pool,
    `SELECT vi.id, vi.invoice_number, vi.status, vi.total_cents, vi.paid_cents, vi.due_date, vi.created_at, v.name AS vendor_name, po.number AS po_number, vi.match_result
       FROM vendor_invoices vi JOIN vendors v ON v.id = vi.vendor_id JOIN purchase_orders po ON po.id = vi.po_id
      WHERE vi.org_id = $1 AND ($2::uuid IS NULL OR po.branch_id = $2) AND ($3::text IS NULL OR vi.status = $3)`,
    [req.scope!.orgId, req.scope!.branchId, q.status ?? null],
    'vi',
    q,
  );
});
apRoutes.post('/vendor-invoices', requirePermission('ap:invoice'), validate({ body: invSchema }), async (req, res) => {
  sendData(res, await createVendorInvoice(req.scope!, actor(req), req.valid.body as z.infer<typeof invSchema>, req.header('x-inject-fault')), 201);
});
/** Uploads the vendor's PDF/image to document storage (sandbox) and returns its key for the invoice. */
apRoutes.post('/vendor-invoices/documents', requirePermission('ap:invoice'), validate({ body: z.object({ fileName: z.string().max(100).regex(/^[\w.-]+\.(pdf|png|jpg)$/i), base64: z.string().max(2_000_000) }) }), async (req, res) => {
  const b = req.valid.body as { fileName: string; base64: string };
  const bytes = Buffer.from(b.base64, 'base64');
  const isPdf = bytes.subarray(0, 4).toString() === '%PDF';
  const isImg = bytes[0] === 0x89 || (bytes[0] === 0xff && bytes[1] === 0xd8);
  if (!isPdf && !isImg) throw unprocessable('UNSUPPORTED_FILE', 'Upload a PDF, PNG or JPEG.');
  const key = `${req.scope!.orgId}/invoices/${Date.now()}-${b.fileName}`;
  sendData(res, await storage.put(key, bytes, isPdf ? 'application/pdf' : 'image/png'), 201);
});
apRoutes.post('/vendor-invoices/:id/resolve', requirePermission('ap:invoice'), validate({ params: idParams, body: z.object({ decision: z.enum(['post', 'cancel']), reason }) }), async (req, res) => {
  const b = req.valid.body as { decision: 'post' | 'cancel'; reason: string };
  sendData(res, await resolveException(req.scope!, actor(req), (req.valid.params as { id: string }).id, b.decision, b.reason));
});
apRoutes.post('/vendor-invoices/:id/void', requirePermission('ap:invoice'), validate({ params: idParams, body: z.object({ reason }) }), async (req, res) => {
  sendData(res, await voidVendorInvoice(req.scope!, actor(req), (req.valid.params as { id: string }).id, (req.valid.body as { reason: string }).reason));
});
/** Paying money: permission + password re-entered recently + Idempotency-Key. */
apRoutes.post('/vendor-invoices/:id/payments', requirePermission('payments:make'), requireRecentReauth, validate({ params: idParams, body: paySchema }), async (req, res) => {
  const key = req.header('idempotency-key');
  if (!key || key.length < 8) throw unprocessable('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header.');
  const out = await payVendorInvoice(req.scope!, actor(req), (req.valid.params as { id: string }).id, { ...(req.valid.body as z.infer<typeof paySchema>), idempotencyKey: key }, req.header('x-inject-fault'));
  sendData(res, out, out.replayed ? 200 : 201);
});
apRoutes.get('/vendor-invoices/:id', requirePermission('ap:invoice'), validate({ params: idParams }), async (req, res) => {
  const { id } = req.valid.params as { id: string };
  const { rows } = await pool.query(`SELECT vi.*, po.branch_id, po.number AS po_number, v.name AS vendor_name FROM vendor_invoices vi JOIN purchase_orders po ON po.id = vi.po_id JOIN vendors v ON v.id = vi.vendor_id WHERE vi.id = $1`, [id]);
  const inv = rows[0];
  if (!inv || inv.org_id !== req.scope!.orgId || (req.scope!.branchId && inv.branch_id !== req.scope!.branchId)) throw notFound('Invoice');
  const [lines, payments] = await Promise.all([
    pool.query(`SELECT * FROM vendor_invoice_lines WHERE invoice_id = $1`, [id]),
    pool.query(`SELECT id, amount_cents, payment_date, method, reference, created_at FROM payments WHERE vendor_invoice_id = $1 ORDER BY created_at`, [id]),
  ]);
  sendData(res, { ...inv, lines: lines.rows, payments: payments.rows });
});
