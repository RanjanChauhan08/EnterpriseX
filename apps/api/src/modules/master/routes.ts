import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { actor } from '../../lib/context.js';
import { conflict, notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { sendList } from '../../lib/list.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { permissionsFor, ROLES } from '../../lib/permissions.js';
import { idParams, reason, uuid } from '../../lib/validation.js';
import { requirePermission, requireRecentReauth } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { newPasswordSchema } from '../auth/routes.js';

export const masterRoutes = Router();
const q = z.object({ q: z.string().trim().max(60).optional() });

masterRoutes.get('/org', requirePermission('org:read'), async (req, res) => {
  const s = req.scope!;
  const [org, branches, departments, warehouses] = await Promise.all([
    pool.query(`SELECT id, name, base_currency FROM organizations WHERE id = $1`, [s.orgId]),
    pool.query(`SELECT id, code, name, state_code FROM branches WHERE org_id = $1 AND ($2::uuid IS NULL OR id = $2) ORDER BY code`, [s.orgId, s.branchId]),
    pool.query(`SELECT d.id, d.code, d.name, d.branch_id FROM departments d JOIN branches b ON b.id = d.branch_id WHERE b.org_id = $1 AND ($2::uuid IS NULL OR b.id = $2) ORDER BY d.code`, [s.orgId, s.branchId]),
    pool.query(`SELECT w.id, w.code, w.name, w.branch_id FROM warehouses w JOIN branches b ON b.id = w.branch_id WHERE b.org_id = $1 AND ($2::uuid IS NULL OR b.id = $2) ORDER BY w.code`, [s.orgId, s.branchId]),
  ]);
  sendData(res, { organization: org.rows[0], branches: branches.rows, departments: departments.rows, warehouses: warehouses.rows, myScope: { ...s, permissions: permissionsFor(s.role) } });
});

// ---------------------------------------------------------------- vendors
const vendorSchema = z.object({
  code: z.string().regex(/^V\d{3,6}$/, 'Like V001.'),
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email(),
  gstin: z.string().regex(/^\d{2}[A-Z]{5}\d{4}[A-Z][0-9A-Z]Z[0-9A-Z]$/, 'Not a valid GSTIN.'),
  paymentTermsDays: z.number().int().min(0).max(180).default(30),
});
masterRoutes.get('/vendors', requirePermission('vendors:read'), validate({ query: q }), async (req, res) => {
  const { rows } = await pool.query(`SELECT id, code, name, email, gstin, payment_terms_days, status FROM vendors WHERE org_id = $1 AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%' OR code = $2) ORDER BY code LIMIT 200`, [req.scope!.orgId, (req.valid.query as { q?: string }).q ?? null]);
  sendData(res, rows);
});
masterRoutes.post('/vendors', requirePermission('vendors:manage'), validate({ body: vendorSchema }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof vendorSchema>;
  const r = await pool.query(`INSERT INTO vendors (org_id, code, name, email, gstin, payment_terms_days) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING *`, [req.scope!.orgId, b.code, b.name, b.email, b.gstin, b.paymentTermsDays]);
  if (!r.rows[0]) throw conflict('VENDOR_EXISTS', 'A vendor with this code already exists.');
  await recordAudit(pool, actor(req), { action: 'vendor.created', entityType: 'vendor', entityId: r.rows[0].id, after: b });
  sendData(res, r.rows[0], 201);
});
masterRoutes.post('/vendors/:id/status', requirePermission('vendors:manage'), validate({ params: idParams, body: z.object({ status: z.enum(['active', 'blocked']), reason }) }), async (req, res) => {
  const b = req.valid.body as { status: string; reason: string };
  const r = await pool.query(`UPDATE vendors SET status = $3 WHERE id = $1 AND org_id = $2 RETURNING id, status`, [(req.valid.params as { id: string }).id, req.scope!.orgId, b.status]);
  if (!r.rows[0]) throw notFound('Vendor');
  await recordAudit(pool, actor(req), { action: `vendor.${b.status}`, entityType: 'vendor', entityId: r.rows[0].id, after: b });
  sendData(res, r.rows[0]);
});

// ---------------------------------------------------------------- customers & items
const customerSchema = z.object({ code: z.string().regex(/^C\d{3,6}$/), name: z.string().trim().min(2).max(120), email: z.string().trim().toLowerCase().email(), stateCode: z.string().regex(/^\d{2}$/), creditLimitCents: z.number().int().min(0).default(0) });
masterRoutes.get('/customers', requirePermission('customers:read'), validate({ query: q }), async (req, res) => {
  const { rows } = await pool.query(`SELECT id, code, name, email, state_code, credit_limit_cents FROM customers WHERE org_id = $1 AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%') ORDER BY code LIMIT 200`, [req.scope!.orgId, (req.valid.query as { q?: string }).q ?? null]);
  sendData(res, rows);
});
masterRoutes.post('/customers', requirePermission('customers:manage'), validate({ body: customerSchema }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof customerSchema>;
  const r = await pool.query(`INSERT INTO customers (org_id, code, name, email, state_code, credit_limit_cents) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING *`, [req.scope!.orgId, b.code, b.name, b.email, b.stateCode, b.creditLimitCents]);
  if (!r.rows[0]) throw conflict('CUSTOMER_EXISTS', 'A customer with this code already exists.');
  await recordAudit(pool, actor(req), { action: 'customer.created', entityType: 'customer', entityId: r.rows[0].id, after: b });
  sendData(res, r.rows[0], 201);
});
masterRoutes.get('/items', requirePermission('items:read'), validate({ query: q }), async (req, res) => {
  const { rows } = await pool.query(`SELECT id, sku, name, uom, tax_rate_bps, sale_price_cents, reorder_level FROM items WHERE org_id = $1 AND ($2::text IS NULL OR name ILIKE '%' || $2 || '%' OR sku = upper($2)) ORDER BY sku LIMIT 200`, [req.scope!.orgId, (req.valid.query as { q?: string }).q ?? null]);
  sendData(res, rows);
});
const itemSchema = z.object({ sku: z.string().regex(/^[A-Z0-9-]{3,30}$/), name: z.string().trim().min(2).max(120), uom: z.string().max(10).default('EA'), taxRateBps: z.union([z.literal(0), z.literal(500), z.literal(1200), z.literal(1800), z.literal(2800)]), salePriceCents: z.number().int().positive(), reorderLevel: z.number().int().min(0).default(0) });
masterRoutes.post('/items', requirePermission('items:manage'), validate({ body: itemSchema }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof itemSchema>;
  const r = await pool.query(`INSERT INTO items (org_id, sku, name, uom, tax_rate_bps, sale_price_cents, reorder_level) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING RETURNING *`, [req.scope!.orgId, b.sku, b.name, b.uom, b.taxRateBps, b.salePriceCents, b.reorderLevel]);
  if (!r.rows[0]) throw conflict('ITEM_EXISTS', 'An item with this SKU already exists.');
  await recordAudit(pool, actor(req), { action: 'item.created', entityType: 'item', entityId: r.rows[0].id, after: b });
  sendData(res, r.rows[0], 201);
});

// ---------------------------------------------------------------- administration
masterRoutes.get('/admin/users', requirePermission('users:manage'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.full_name, u.role, u.mfa_enabled, u.branch_id, u.department_id, u.approval_limit_cents, u.disabled_at,
            coalesce(array_agg(w.code) FILTER (WHERE w.code IS NOT NULL), '{}') AS warehouses
       FROM users u LEFT JOIN user_warehouses uw ON uw.user_id = u.id LEFT JOIN warehouses w ON w.id = uw.warehouse_id
      WHERE u.org_id = $1 GROUP BY u.id ORDER BY u.role, u.email`,
    [req.scope!.orgId],
  );
  sendData(res, rows);
});
const userSchema = z.object({
  email: z.string().trim().toLowerCase().email(),
  fullName: z.string().trim().min(2).max(120),
  role: z.enum(ROLES),
  password: newPasswordSchema.shape.newPassword,
  branchId: uuid.nullable().default(null),
  departmentId: uuid.nullable().default(null),
  approvalLimitCents: z.number().int().min(0).max(1e12).default(0),
  warehouseIds: z.array(uuid).max(20).default([]),
});
/** Creating users is sensitive: admin only, password re-entered, fully audited. MFA is on for privileged roles. */
masterRoutes.post('/admin/users', requirePermission('users:manage'), requireRecentReauth, validate({ body: userSchema }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof userSchema>;
  const hash = await bcrypt.hash(b.password, 12);
  const user = await withTransaction(async (tx) => {
    const r = await tx.query(
      `INSERT INTO users (email, full_name, password_hash, role, mfa_enabled, org_id, branch_id, department_id, approval_limit_cents) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT (email) DO NOTHING RETURNING id, email, full_name, role, mfa_enabled`,
      [b.email, b.fullName, hash, b.role, ['finance_officer', 'erp_admin'].includes(b.role), req.scope!.orgId, b.branchId, b.departmentId, b.approvalLimitCents],
    );
    if (!r.rows[0]) throw conflict('EMAIL_TAKEN', 'A user with this email already exists.');
    for (const w of b.warehouseIds) await tx.query(`INSERT INTO user_warehouses (user_id, warehouse_id) VALUES ($1,$2)`, [r.rows[0].id, w]);
    await recordAudit(tx, actor(req), { action: 'user.created', entityType: 'user', entityId: r.rows[0].id, after: { ...b, password: undefined } });
    return r.rows[0];
  });
  sendData(res, user, 201);
});
masterRoutes.post('/admin/users/:id/access', requirePermission('users:manage'), requireRecentReauth, validate({ params: idParams, body: z.object({ approvalLimitCents: z.number().int().min(0).optional(), disabled: z.boolean().optional(), reason }) }), async (req, res) => {
  const { id } = req.valid.params as { id: string };
  const b = req.valid.body as { approvalLimitCents?: number; disabled?: boolean; reason: string };
  const out = await withTransaction(async (tx) => {
    const before = await tx.query(`SELECT approval_limit_cents, disabled_at FROM users WHERE id = $1 AND org_id = $2 FOR UPDATE`, [id, req.scope!.orgId]);
    if (!before.rows[0]) throw notFound('User');
    const r = await tx.query(
      `UPDATE users SET approval_limit_cents = coalesce($2, approval_limit_cents), disabled_at = CASE WHEN $3::boolean IS NULL THEN disabled_at WHEN $3 THEN now() ELSE NULL END WHERE id = $1 RETURNING id, approval_limit_cents, disabled_at`,
      [id, b.approvalLimitCents ?? null, b.disabled ?? null],
    );
    if (b.disabled) await tx.query(`UPDATE sessions SET revoked_at = now(), revoke_reason = 'user disabled' WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
    await recordAudit(tx, actor(req), { action: 'user.access_changed', entityType: 'user', entityId: id, before: before.rows[0], after: { ...r.rows[0], reason: b.reason } });
    return r.rows[0];
  });
  sendData(res, out);
});

masterRoutes.get('/audit', requirePermission('audit:read'), validate({ query: pageQuerySchema.extend({ entityType: z.string().max(40).optional(), entityId: z.string().max(80).optional() }) }), async (req, res) => {
  const qq = req.valid.query as { limit: number; cursor?: string; entityType?: string; entityId?: string };
  await sendList(
    res,
    pool,
    `SELECT a.id, a.action, a.entity_type, a.entity_id, a.actor_role, u.email AS actor_email, a.before, a.after, a.request_id, a.created_at
       FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id
      WHERE (u.org_id = $1 OR a.actor_id IS NULL) AND ($2::uuid IS NULL OR a.branch_id IS NULL OR a.branch_id = $2)
        AND ($3::text IS NULL OR a.entity_type = $3) AND ($4::text IS NULL OR a.entity_id = $4)`,
    [req.scope!.orgId, req.scope!.branchId, qq.entityType ?? null, qq.entityId ?? null],
    'a',
    qq,
  );
});
