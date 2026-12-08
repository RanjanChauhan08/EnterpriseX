/**
 * The agent's tools. Least privilege: each tool names the permission it needs and runs with the
 * CALLING USER's scope (never a service account), through the same service functions as the REST API.
 * Arguments are validated with Zod before execution; outputs are small, structured and audited.
 * Consequential tools change business data and always wait for a human approval.
 */
import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { pool } from '../../db/pool.js';
import type { Actor } from '../../lib/context.js';
import { notFound } from '../../lib/errors.js';
import type { Permission } from '../../lib/permissions.js';
import type { Scope } from '../../lib/scope.js';
import { createPo, getPo, submitPo } from '../procurement/service.js';

export interface Tool<A extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  permission: Permission;
  consequential: boolean;
  schema: A;
  run: (scope: Scope, who: Actor, args: z.infer<A>) => Promise<unknown>;
}

const def = <A extends z.ZodTypeAny>(t: Tool<A>) => t as unknown as Tool;
const code = (prefix: string) => z.string().trim().toUpperCase().regex(new RegExp(`^${prefix}[A-Z0-9-]{1,20}$`));

export const TOOLS: Tool[] = [
  def({
    name: 'search_vendors',
    description: 'Find active vendors by name or code. Returns code, name, payment terms.',
    permission: 'vendors:read',
    consequential: false,
    schema: z.object({ query: z.string().trim().min(1).max(60) }),
    run: async (s, _w, a) =>
      (await pool.query(`SELECT code, name, payment_terms_days, status FROM vendors WHERE org_id = $1 AND (name ILIKE '%' || $2 || '%' OR code = upper($2)) ORDER BY code LIMIT 10`, [s.orgId, a.query])).rows,
  }),
  def({
    name: 'low_stock_items',
    description: 'Items at or below their reorder level in the warehouses you can see, with the last purchase price and vendor.',
    permission: 'stock:read',
    consequential: false,
    schema: z.object({ warehouseCode: z.string().trim().toUpperCase().max(10).optional() }),
    run: async (s, _w, a) =>
      (
        await pool.query(
          `SELECT i.sku, i.name, w.code AS warehouse, coalesce(sl.qty, 0)::float AS qty, i.reorder_level,
                  (SELECT pl.unit_price_cents FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id WHERE pl.item_id = i.id ORDER BY po.created_at DESC LIMIT 1) AS last_price_cents,
                  (SELECT v.code FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id JOIN vendors v ON v.id = po.vendor_id WHERE pl.item_id = i.id ORDER BY po.created_at DESC LIMIT 1) AS last_vendor
             FROM items i CROSS JOIN warehouses w JOIN branches b ON b.id = w.branch_id LEFT JOIN stock_levels sl ON sl.item_id = i.id AND sl.warehouse_id = w.id
            WHERE i.org_id = $1 AND b.org_id = $1 AND ($2::uuid IS NULL OR w.branch_id = $2) AND ($3::text IS NULL OR w.code = $3) AND coalesce(sl.qty, 0) <= i.reorder_level
            ORDER BY i.sku LIMIT 20`,
          [s.orgId, s.branchId, a.warehouseCode ?? null],
        )
      ).rows,
  }),
  def({
    name: 'get_purchase_order',
    description: 'Status, vendor, total and lines of one purchase order by number (PO-000123).',
    permission: 'po:read',
    consequential: false,
    schema: z.object({ number: code('PO-') }),
    run: async (s, _w, a) => {
      const r = await pool.query(`SELECT id FROM purchase_orders WHERE number = $1 AND org_id = $2`, [a.number, s.orgId]);
      if (!r.rows[0]) throw notFound('Purchase order');
      const po = await getPo(pool, s, r.rows[0].id);
      return { id: po.id, number: po.number, status: po.status, totalCents: Number(po.total_cents) };
    },
  }),
  def({
    name: 'list_open_invoices',
    description: 'Posted vendor invoices not yet fully paid, oldest due first.',
    permission: 'ap:invoice',
    consequential: false,
    schema: z.object({}),
    run: async (s) =>
      (
        await pool.query(
          `SELECT vi.invoice_number, v.name AS vendor, vi.due_date::text, (vi.total_cents - vi.paid_cents) AS open_cents FROM vendor_invoices vi JOIN vendors v ON v.id = vi.vendor_id JOIN purchase_orders po ON po.id = vi.po_id
            WHERE vi.org_id = $1 AND ($2::uuid IS NULL OR po.branch_id = $2) AND vi.status IN ('posted','partially_paid') ORDER BY vi.due_date LIMIT 20`,
          [s.orgId, s.branchId],
        )
      ).rows,
  }),
  def({
    name: 'draft_purchase_order',
    description: 'Creates a DRAFT purchase order (not sent, not approved). Requires human approval.',
    permission: 'po:create',
    consequential: true,
    schema: z.object({
      vendorCode: code('V'),
      warehouseCode: z.string().trim().toUpperCase().max(10),
      departmentCode: z.string().trim().toUpperCase().max(10),
      lines: z.array(z.object({ sku: z.string().trim().toUpperCase().max(30), qty: z.number().positive().max(10_000), unitPriceCents: z.number().int().positive().max(1e9) })).min(1).max(10),
    }),
    run: async (s, w, a) => {
      const ids = await pool.query(
        `SELECT (SELECT id FROM vendors WHERE org_id = $1 AND code = $2) AS vendor, (SELECT w.id FROM warehouses w JOIN branches b ON b.id = w.branch_id WHERE b.org_id = $1 AND w.code = $3) AS warehouse,
                (SELECT d.id FROM departments d JOIN branches b ON b.id = d.branch_id JOIN warehouses w ON w.branch_id = b.id WHERE b.org_id = $1 AND d.code = $4 AND w.code = $3) AS department`,
        [s.orgId, a.vendorCode, a.warehouseCode, a.departmentCode],
      );
      const r = ids.rows[0];
      if (!r.vendor || !r.warehouse || !r.department) throw notFound('Vendor, warehouse or department');
      const items = await pool.query(`SELECT id, sku FROM items WHERE org_id = $1 AND sku = ANY($2)`, [s.orgId, a.lines.map((l) => l.sku)]);
      const bySku = new Map(items.rows.map((i) => [i.sku, i.id]));
      if (a.lines.some((l) => !bySku.has(l.sku))) throw notFound('Item');
      const po = await createPo(s, w, { vendorId: r.vendor, warehouseId: r.warehouse, departmentId: r.department, notes: 'Drafted by the AI agent after human approval', lines: a.lines.map((l) => ({ itemId: bySku.get(l.sku), qty: l.qty, unitPriceCents: l.unitPriceCents })) });
      return { id: po.id, number: po.number, status: po.status, totalCents: Number(po.total_cents) };
    },
  }),
  def({
    name: 'submit_purchase_order',
    description: 'Submits a draft purchase order for the normal approval chain. Requires human approval.',
    permission: 'po:create',
    consequential: true,
    schema: z.object({ poId: z.string().uuid() }),
    run: async (s, w, a) => {
      const po = await submitPo(s, w, a.poId);
      return { id: po.id, number: po.number, status: po.status };
    },
  }),
];

export const toolByName = new Map(TOOLS.map((t) => [t.name, t]));
/** JSON-schema-ish description for the planner / MCP tools/list (only tools the role may use). */
export const describeTools = (allowed: (t: Tool) => boolean) =>
  TOOLS.filter(allowed).map((t) => ({ name: t.name, description: t.description, consequential: t.consequential, inputSchema: zodToJsonSchema(t.schema, { $refStrategy: 'none' }) }));
