import type { Db } from '../../db/pool.js';
import { ACC } from '../../lib/erp.js';

/** Account balances in one grouped query (index journal_lines_account_idx + journal_period_idx). */
export async function ledgerBalances(db: Db, orgId: string, branchId: string | null, from?: string, to?: string) {
  const { rows } = await db.query(
    `SELECT a.code, a.name, a.type, coalesce(sum(l.debit_cents), 0)::bigint AS debit, coalesce(sum(l.credit_cents), 0)::bigint AS credit
       FROM accounts a
       LEFT JOIN journal_lines l ON l.org_id = a.org_id AND l.account_code = a.code
        AND EXISTS (SELECT 1 FROM journal_entries j WHERE j.id = l.entry_id AND ($2::uuid IS NULL OR j.branch_id = $2)
                    AND ($3::date IS NULL OR j.entry_date >= $3) AND ($4::date IS NULL OR j.entry_date <= $4))
      WHERE a.org_id = $1 GROUP BY a.code, a.name, a.type ORDER BY a.code`,
    [orgId, branchId, from ?? null, to ?? null],
  );
  return rows.map((r) => ({ code: r.code, name: r.name, type: r.type, debit: Number(r.debit), credit: Number(r.credit) }));
}

/**
 * The checks every incident runbook starts with. Each compares two independent records of the same
 * fact; any difference names the module that drifted.
 */
export async function integrityReport(db: Db, orgId: string) {
  const one = async (sql: string, params: unknown[] = [orgId]) => (await db.query(sql, params)).rows[0];
  const gl = async (code: string) =>
    Number((await one(`SELECT coalesce(sum(debit_cents - credit_cents), 0) AS b FROM journal_lines WHERE org_id = $1 AND account_code = $2`, [orgId, code])).b);
  const unbalanced = await one(
    `SELECT count(*)::int AS n FROM (SELECT j.id FROM journal_entries j JOIN journal_lines l ON l.entry_id = j.id WHERE j.org_id = $1 GROUP BY j.id HAVING sum(l.debit_cents) <> sum(l.credit_cents)) x`,
  );
  const stockDrift = await one(
    `SELECT count(*)::int AS n FROM stock_levels s JOIN items i ON i.id = s.item_id
      LEFT JOIN (SELECT item_id, warehouse_id, sum(qty) q, sum(value_cents) v FROM stock_ledger GROUP BY 1, 2) g ON g.item_id = s.item_id AND g.warehouse_id = s.warehouse_id
      WHERE i.org_id = $1 AND (s.qty <> coalesce(g.q, 0) OR s.value_cents <> coalesce(g.v, 0))`,
  );
  const stockValue = Number((await one(`SELECT coalesce(sum(s.value_cents), 0) AS v FROM stock_levels s JOIN items i ON i.id = s.item_id WHERE i.org_id = $1`)).v);
  const uninvoiced = Number(
    (await one(
      `SELECT coalesce(sum(round((pl.received_qty - pl.invoiced_qty) * pl.unit_price_cents)), 0) AS v FROM po_lines pl JOIN purchase_orders po ON po.id = pl.po_id WHERE po.org_id = $1`,
    )).v,
  );
  const apOpen = Number((await one(`SELECT coalesce(sum(total_cents - paid_cents), 0) AS v FROM vendor_invoices WHERE org_id = $1 AND status IN ('posted','partially_paid','paid')`)).v);
  const arOpen = Number((await one(`SELECT coalesce(sum(total_cents - paid_cents), 0) AS v FROM customer_invoices WHERE org_id = $1`)).v);
  const dupInvoices = await one(`SELECT count(*)::int AS n FROM (SELECT source_id FROM journal_entries WHERE org_id = $1 AND source_type = 'vendor_invoice' AND reversal_of IS NULL GROUP BY source_id HAVING count(*) > 1) x`);
  const [inv, grni, ap, ar] = [await gl(ACC.inventory), await gl(ACC.grni), await gl(ACC.ap), await gl(ACC.ar)];
  const checks = [
    { id: 'ledger_balanced', ok: unbalanced.n === 0, detail: { unbalancedEntries: unbalanced.n } },
    { id: 'stock_ledger_matches_levels', ok: stockDrift.n === 0, detail: { driftingBins: stockDrift.n } },
    { id: 'inventory_gl_matches_stock', ok: inv === stockValue, detail: { glCents: inv, stockCents: stockValue } },
    { id: 'grni_matches_uninvoiced_receipts', ok: -grni === uninvoiced, detail: { glCents: -grni, receiptsCents: uninvoiced } },
    { id: 'ap_gl_matches_open_invoices', ok: -ap === apOpen, detail: { glCents: -ap, invoicesCents: apOpen } },
    { id: 'ar_gl_matches_open_invoices', ok: ar === arOpen, detail: { glCents: ar, invoicesCents: arOpen } },
    { id: 'no_duplicate_invoice_postings', ok: dupInvoices.n === 0, detail: { duplicates: dupInvoices.n } },
  ];
  return { ok: checks.every((c) => c.ok), checkedAt: new Date().toISOString(), checks };
}
