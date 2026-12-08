import { Router } from 'express';
import { pool } from '../../db/pool.js';
import { sendData } from '../../lib/http.js';
import { can } from '../../lib/permissions.js';

/**
 * One call per dashboard. Each tile is computed only if the user's role may see that module, so the
 * executive view simply shows the union of what the user is allowed to see.
 */
export const dashboardRoutes = Router();
dashboardRoutes.get('/', async (req, res) => {
  const s = req.scope!;
  const p = [s.orgId, s.branchId];
  const one = async (sql: string) => (await pool.query(sql, p)).rows[0];
  const out: Record<string, unknown> = {};
  if (can(s.role, 'po:read'))
    out.procurement = await one(`SELECT count(*) FILTER (WHERE status = 'pending_approval')::int AS pending_approval, count(*) FILTER (WHERE status IN ('approved','partially_received'))::int AS awaiting_receipt,
      coalesce(sum(total_cents) FILTER (WHERE created_at > now() - interval '30 days' AND status NOT IN ('cancelled','rejected')), 0)::bigint AS spend_30d_cents
      FROM purchase_orders WHERE org_id = $1 AND ($2::uuid IS NULL OR branch_id = $2)`);
  if (can(s.role, 'stock:read'))
    out.inventory = await one(`SELECT coalesce(sum(sl.value_cents), 0)::bigint AS stock_value_cents, count(*) FILTER (WHERE sl.qty <= i.reorder_level)::int AS low_stock_bins
      FROM stock_levels sl JOIN items i ON i.id = sl.item_id JOIN warehouses w ON w.id = sl.warehouse_id WHERE i.org_id = $1 AND ($2::uuid IS NULL OR w.branch_id = $2)`);
  if (can(s.role, 'so:read'))
    out.sales = await one(`SELECT count(*) FILTER (WHERE status = 'confirmed')::int AS to_deliver, count(*) FILTER (WHERE status = 'delivered')::int AS to_invoice,
      coalesce(sum(total_cents) FILTER (WHERE created_at > now() - interval '30 days' AND status <> 'cancelled'), 0)::bigint AS sales_30d_cents
      FROM sales_orders WHERE org_id = $1 AND ($2::uuid IS NULL OR branch_id = $2)`);
  if (can(s.role, 'reports:read') || can(s.role, 'ap:invoice'))
    out.finance = await one(`SELECT
      (SELECT coalesce(sum(vi.total_cents - vi.paid_cents), 0) FROM vendor_invoices vi JOIN purchase_orders po ON po.id = vi.po_id WHERE vi.org_id = $1 AND ($2::uuid IS NULL OR po.branch_id = $2) AND vi.status IN ('posted','partially_paid'))::bigint AS payables_cents,
      (SELECT count(*) FROM vendor_invoices vi JOIN purchase_orders po ON po.id = vi.po_id WHERE vi.org_id = $1 AND ($2::uuid IS NULL OR po.branch_id = $2) AND vi.status = 'exception')::int AS invoice_exceptions,
      (SELECT coalesce(sum(ci.total_cents - ci.paid_cents), 0) FROM customer_invoices ci JOIN sales_orders so ON so.id = ci.so_id WHERE ci.org_id = $1 AND ($2::uuid IS NULL OR so.branch_id = $2))::bigint AS receivables_cents,
      (SELECT coalesce(sum(l.debit_cents - l.credit_cents), 0) FROM journal_lines l JOIN journal_entries j ON j.id = l.entry_id WHERE l.org_id = $1 AND ($2::uuid IS NULL OR j.branch_id = $2) AND l.account_code = '1100')::bigint AS bank_cents`);
  if (can(s.role, 'vendors:read'))
    out.vendors = (await pool.query(`SELECT v.name, count(po.id)::int AS orders, coalesce(sum(po.total_cents), 0)::bigint AS spend_cents FROM vendors v LEFT JOIN purchase_orders po ON po.vendor_id = v.id AND po.status NOT IN ('cancelled','rejected') AND ($2::uuid IS NULL OR po.branch_id = $2)
      WHERE v.org_id = $1 GROUP BY v.id ORDER BY spend_cents DESC LIMIT 5`, p)).rows;
  if (can(s.role, 'approvals:decide'))
    out.approvals = await one(`SELECT count(*)::int AS waiting FROM approvals a JOIN purchase_orders po ON po.id = a.entity_id WHERE a.decision IS NULL AND po.org_id = $1 AND ($2::uuid IS NULL OR po.branch_id = $2) AND a.approver_role = '${s.role}'`);
  sendData(res, out);
});
