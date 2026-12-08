import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import { actor } from '../../lib/context.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { sendList } from '../../lib/list.js';
import { pageQuerySchema } from '../../lib/pagination.js';
import { finance } from '../../lib/providers.js';
import { scopeSql } from '../../lib/scope.js';
import { idParams, isoDate, reason } from '../../lib/validation.js';
import { requirePermission, requireRecentReauth } from '../../middleware/auth.js';
import { idempotent } from '../../middleware/idempotency.js';
import { validate } from '../../middleware/validate.js';
import { postJournal, reverseJournal } from './ledger.js';
import { integrityReport, ledgerBalances } from './reports.js';

export const financeRoutes = Router();
const period = z.string().regex(/^\d{4}-\d{2}$/, 'Use YYYY-MM.');

financeRoutes.get('/accounts', requirePermission('items:read'), async (req, res) => {
  const { rows } = await pool.query(`SELECT code, name, type, is_control, active FROM accounts WHERE org_id = $1 ORDER BY code`, [req.scope!.orgId]);
  sendData(res, rows);
});
financeRoutes.post(
  '/accounts',
  requirePermission('ledger:post'),
  validate({ body: z.object({ code: z.string().regex(/^\d{4}$/), name: z.string().trim().min(2).max(80), type: z.enum(['asset', 'liability', 'equity', 'revenue', 'expense']) }) }),
  async (req, res) => {
    const b = req.valid.body as { code: string; name: string; type: string };
    const r = await pool.query(`INSERT INTO accounts (org_id, code, name, type) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING *`, [req.scope!.orgId, b.code, b.name, b.type]);
    if (!r.rows[0]) throw conflict('ACCOUNT_EXISTS', 'An account with this code already exists.');
    await recordAudit(pool, actor(req), { action: 'account.created', entityType: 'account', entityId: b.code, after: b });
    sendData(res, r.rows[0], 201);
  },
);

financeRoutes.get('/journals', requirePermission('ledger:read'), validate({ query: pageQuerySchema.extend({ period: period.optional(), sourceType: z.string().max(30).optional() }) }), async (req, res) => {
  const q = req.valid.query as { limit: number; cursor?: string; period?: string; sourceType?: string };
  const s = scopeSql(req.scope!, 'j', 1);
  await sendList(
    res,
    pool,
    `SELECT j.id, j.number, j.entry_date, j.period, j.source_type, j.source_id, j.memo, j.reversal_of, j.created_at,
            (SELECT sum(debit_cents) FROM journal_lines l WHERE l.entry_id = j.id) AS amount_cents
       FROM journal_entries j WHERE ${s.sql} AND ($3::text IS NULL OR j.period = $3) AND ($4::text IS NULL OR j.source_type = $4)`,
    [...s.params, q.period ?? null, q.sourceType ?? null],
    'j',
    q,
  );
});
financeRoutes.get('/journals/:id', requirePermission('ledger:read'), validate({ params: idParams }), async (req, res) => {
  const { id } = req.valid.params as { id: string };
  const { rows } = await pool.query(`SELECT * FROM journal_entries WHERE id = $1`, [id]);
  const e = rows[0];
  if (!e || e.org_id !== req.scope!.orgId || (req.scope!.branchId && e.branch_id && e.branch_id !== req.scope!.branchId)) throw notFound('Journal entry');
  const lines = await pool.query(`SELECT l.account_code, a.name AS account_name, l.debit_cents, l.credit_cents, l.memo FROM journal_lines l JOIN accounts a ON a.org_id = l.org_id AND a.code = l.account_code WHERE entry_id = $1 ORDER BY l.id`, [id]);
  sendData(res, { ...e, lines: lines.rows });
});

const manualSchema = z.object({
  date: isoDate,
  memo: z.string().trim().min(3).max(200),
  lines: z.array(z.object({ account: z.string().regex(/^\d{4}$/), debit: z.number().int().min(0).default(0), credit: z.number().int().min(0).default(0), memo: z.string().max(120).optional() })).min(2).max(50),
});
/** Manual journals: validated by the finance service, never on control accounts (AP/AR/inventory/GRNI). */
financeRoutes.post('/journals', requirePermission('ledger:post'), idempotent, validate({ body: manualSchema }), async (req, res) => {
  const b = req.valid.body as z.infer<typeof manualSchema>;
  const key = req.header('idempotency-key');
  if (!key) throw unprocessable('IDEMPOTENCY_KEY_REQUIRED', 'Send an Idempotency-Key header.');
  const scope = req.scope!;
  const accts = await pool.query(`SELECT code, is_control, active FROM accounts WHERE org_id = $1 AND code = ANY($2)`, [scope.orgId, b.lines.map((l) => l.account)]);
  const check = await finance<{ valid: boolean; errors: string[] }>('/v1/journals/validate', { lines: b.lines, accounts: accts.rows });
  if (!check.valid) throw unprocessable('JOURNAL_INVALID', 'The journal entry is not valid.', { errors: check.errors });
  const je = await withTransaction(async (tx) => {
    const r = await postJournal(tx, { orgId: scope.orgId, branchId: scope.branchId, date: b.date, sourceType: 'manual', memo: b.memo, idempotencyKey: `manual:${scope.userId}:${key}`, createdBy: scope.userId, lines: b.lines });
    await recordAudit(tx, actor(req), { action: 'journal.posted', entityType: 'journal_entry', entityId: r.id, branchId: scope.branchId, after: b });
    return r;
  });
  sendData(res, je, 201);
});
financeRoutes.post('/journals/:id/reverse', requirePermission('ledger:post'), validate({ params: idParams, body: z.object({ reason }) }), async (req, res) => {
  const { id } = req.valid.params as { id: string };
  const { rows } = await pool.query(`SELECT org_id, source_type FROM journal_entries WHERE id = $1`, [id]);
  if (!rows[0] || rows[0].org_id !== req.scope!.orgId) throw notFound('Journal entry');
  if (rows[0].source_type !== 'manual') throw unprocessable('SYSTEM_ENTRY', 'System postings are reversed through their document (receipt, invoice, payment).');
  const r = await withTransaction(async (tx) => {
    const out = await reverseJournal(tx, id, (req.valid.body as { reason: string }).reason, req.scope!.userId);
    await recordAudit(tx, actor(req), { action: 'journal.reversed', entityType: 'journal_entry', entityId: id, after: out });
    return out;
  });
  sendData(res, r, 201);
});

financeRoutes.get('/periods', requirePermission('ledger:read'), async (req, res) => {
  const { rows } = await pool.query(`SELECT period, status, closed_at FROM fiscal_periods WHERE org_id = $1 ORDER BY period DESC`, [req.scope!.orgId]);
  sendData(res, rows);
});
/** Closing a period needs the password again and a clean integrity report (balanced ledger, reconciled subledgers). */
financeRoutes.post('/periods/:period/close', requirePermission('periods:manage'), requireRecentReauth, validate({ params: z.object({ period }) }), async (req, res) => {
  const { period: p } = req.valid.params as { period: string };
  const integrity = await integrityReport(pool, req.scope!.orgId);
  if (!integrity.ok) throw conflict('INTEGRITY_FAILED', 'The ledger does not reconcile; fix the differences before closing.', { checks: integrity.checks.filter((c) => !c.ok) });
  const r = await pool.query(`UPDATE fiscal_periods SET status = 'closed', closed_at = now(), closed_by = $3 WHERE org_id = $1 AND period = $2 AND status = 'open' RETURNING period, status`, [req.scope!.orgId, p, req.scope!.userId]);
  if (!r.rows[0]) throw conflict('PERIOD_NOT_OPEN', 'This period does not exist or is already closed.');
  await recordAudit(pool, actor(req), { action: 'period.closed', entityType: 'fiscal_period', entityId: p });
  sendData(res, r.rows[0]);
});
financeRoutes.post('/periods/:period/reopen', requirePermission('periods:manage'), requireRecentReauth, validate({ params: z.object({ period }), body: z.object({ reason }) }), async (req, res) => {
  const { period: p } = req.valid.params as { period: string };
  const r = await pool.query(`UPDATE fiscal_periods SET status = 'open', closed_at = NULL, closed_by = NULL WHERE org_id = $1 AND period = $2 AND status = 'closed' RETURNING period, status`, [req.scope!.orgId, p]);
  if (!r.rows[0]) throw conflict('PERIOD_NOT_CLOSED', 'This period is not closed.');
  await recordAudit(pool, actor(req), { action: 'period.reopened', entityType: 'fiscal_period', entityId: p, after: req.valid.body });
  sendData(res, r.rows[0]);
});

// ------------------------------------------------------------------ reports (finance service shapes them)
const reportQuery = z.object({ from: isoDate.optional(), to: isoDate.optional(), branchId: z.string().uuid().optional() });
const branchFor = (req: { scope?: { branchId: string | null } }, wanted?: string) => req.scope!.branchId ?? wanted ?? null;

financeRoutes.get('/reports/trial-balance', requirePermission('reports:read'), validate({ query: reportQuery }), async (req, res) => {
  const q = req.valid.query as z.infer<typeof reportQuery>;
  const balances = await ledgerBalances(pool, req.scope!.orgId, branchFor(req, q.branchId), q.from, q.to);
  sendData(res, await finance('/v1/reports/trial-balance', { balances }));
});
financeRoutes.get('/reports/profit-and-loss', requirePermission('reports:read'), validate({ query: reportQuery }), async (req, res) => {
  const q = req.valid.query as z.infer<typeof reportQuery>;
  const balances = await ledgerBalances(pool, req.scope!.orgId, branchFor(req, q.branchId), q.from, q.to);
  sendData(res, await finance('/v1/reports/profit-and-loss', { balances }));
});
financeRoutes.get('/reports/balance-sheet', requirePermission('reports:read'), validate({ query: reportQuery }), async (req, res) => {
  const q = req.valid.query as z.infer<typeof reportQuery>;
  const balances = await ledgerBalances(pool, req.scope!.orgId, branchFor(req, q.branchId), undefined, q.to);
  sendData(res, await finance('/v1/reports/balance-sheet', { balances }));
});
financeRoutes.get('/reports/ap-aging', requirePermission('reports:read'), async (req, res) => {
  const s = scopeSql(req.scope!, 'po', 1);
  const { rows } = await pool.query(
    `SELECT vi.id, vi.invoice_number, v.name AS vendor, vi.due_date::text, (vi.total_cents - vi.paid_cents) AS open_cents
       FROM vendor_invoices vi JOIN purchase_orders po ON po.id = vi.po_id JOIN vendors v ON v.id = vi.vendor_id
      WHERE ${s.sql} AND vi.status IN ('posted','partially_paid')`,
    s.params,
  );
  sendData(res, await finance('/v1/reports/aging', { asOf: new Date().toISOString().slice(0, 10), items: rows.map((r) => ({ ...r, open_cents: Number(r.open_cents) })) }));
});
financeRoutes.get('/reports/stock-valuation', requirePermission('stock:read'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT i.sku, i.name, w.code AS warehouse, s.qty::float AS qty, s.value_cents::bigint AS value_cents,
            CASE WHEN s.qty > 0 THEN round(s.value_cents / s.qty) ELSE 0 END AS avg_cost_cents
       FROM stock_levels s JOIN items i ON i.id = s.item_id JOIN warehouses w ON w.id = s.warehouse_id
      WHERE i.org_id = $1 AND ($2::uuid IS NULL OR w.branch_id = $2) AND s.qty > 0 ORDER BY i.sku, w.code`,
    [req.scope!.orgId, req.scope!.branchId],
  );
  sendData(res, { lines: rows, totalValueCents: rows.reduce((s, r) => s + Number(r.value_cents), 0) });
});
/** Cross-module integrity: ledger balance and subledger-to-GL reconciliation (incident runbooks start here). */
financeRoutes.get('/integrity', requirePermission('reports:read'), async (req, res) => {
  sendData(res, await integrityReport(pool, req.scope!.orgId));
});
/** Accounting export for the external accountant (CSV or JSON), produced by the finance service. */
financeRoutes.get('/export', requirePermission('reports:read'), validate({ query: z.object({ period, format: z.enum(['csv', 'json']).default('csv') }) }), async (req, res) => {
  const q = req.valid.query as { period: string; format: 'csv' | 'json' };
  const { rows } = await pool.query(
    `SELECT j.number, j.entry_date::text AS date, j.memo, l.account_code AS account, l.debit_cents AS debit, l.credit_cents AS credit
       FROM journal_entries j JOIN journal_lines l ON l.entry_id = j.id WHERE j.org_id = $1 AND j.period = $2 ORDER BY j.number, l.id`,
    [req.scope!.orgId, q.period],
  );
  const out = await finance<{ content: string; checksum: string; rows: number }>('/v1/export', { format: q.format, lines: rows.map((r) => ({ ...r, debit: Number(r.debit), credit: Number(r.credit) })) });
  await recordAudit(pool, actor(req), { action: 'ledger.exported', entityType: 'fiscal_period', entityId: q.period, after: { rows: out.rows, checksum: out.checksum } });
  res.setHeader('X-Checksum-Sha256', out.checksum);
  if (q.format === 'csv') res.type('text/csv').attachment(`journal-${q.period}.csv`).send(out.content);
  else sendData(res, out);
});
/** Import: validated (balance, accounts, duplicates) by the finance service, then posted all-or-nothing. */
financeRoutes.post('/import', requirePermission('ledger:post'), validate({ body: z.object({ format: z.enum(['csv', 'json']), content: z.string().min(1).max(500_000), dryRun: z.boolean().default(true) }) }), async (req, res) => {
  const b = req.valid.body as { format: 'csv' | 'json'; content: string; dryRun: boolean };
  const scope = req.scope!;
  const accts = await pool.query(`SELECT code, is_control, active FROM accounts WHERE org_id = $1`, [scope.orgId]);
  const parsed = await finance<{ valid: boolean; errors: string[]; entries: { ref: string; date: string; memo: string; lines: { account: string; debit: number; credit: number }[] }[] }>('/v1/import/validate', { format: b.format, content: b.content, accounts: accts.rows });
  if (!parsed.valid) throw unprocessable('IMPORT_INVALID', 'The import file has errors; nothing was posted.', { errors: parsed.errors.slice(0, 50) });
  if (b.dryRun) return sendData(res, { dryRun: true, entries: parsed.entries.length });
  const posted = await withTransaction(async (tx) => {
    const out = [];
    for (const e of parsed.entries)
      out.push(await postJournal(tx, { orgId: scope.orgId, branchId: scope.branchId, date: e.date, sourceType: 'manual', memo: `Import ${e.ref}: ${e.memo}`, idempotencyKey: `import:${scope.orgId}:${e.ref}`, createdBy: scope.userId, lines: e.lines }));
    await recordAudit(tx, actor(req), { action: 'ledger.imported', entityType: 'import', after: { entries: out.length } });
    return out;
  });
  sendData(res, { dryRun: false, posted: posted.filter((p) => !p.duplicate).length, duplicates: posted.filter((p) => p.duplicate).length }, 201);
});
