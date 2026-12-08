import type { Db } from '../../db/pool.js';
import { badRequest, conflict, unprocessable } from '../../lib/errors.js';
import { docNumber } from '../../lib/erp.js';
import { postings } from '../../lib/metrics.js';

export interface JournalLine {
  account: string;
  debit?: number;
  credit?: number;
  memo?: string;
}
export interface JournalInput {
  orgId: string;
  branchId?: string | null;
  date?: string; // YYYY-MM-DD, default today
  sourceType: string;
  sourceId?: string | null;
  memo: string;
  idempotencyKey: string;
  lines: JournalLine[];
  createdBy?: string | null;
  reversalOf?: string | null;
}

/**
 * Posts one balanced journal entry. Idempotent by key: posting the same business event twice returns the
 * first entry (duplicate invoice posting, INC-2). Balance and open period are enforced again by the
 * deferred database trigger, so even a bug here cannot commit an unbalanced ledger (INC-1).
 */
export async function postJournal(db: Db, j: JournalInput): Promise<{ id: string; number: string; duplicate: boolean }> {
  const lines = j.lines.filter((l) => (l.debit ?? 0) > 0 || (l.credit ?? 0) > 0);
  const debit = lines.reduce((s, l) => s + (l.debit ?? 0), 0);
  const credit = lines.reduce((s, l) => s + (l.credit ?? 0), 0);
  if (lines.length < 2 || debit !== credit || debit <= 0) {
    postings.inc({ source: j.sourceType, outcome: 'rejected' });
    throw unprocessable('JOURNAL_UNBALANCED', 'Debits and credits must be equal and non-zero.', { debit, credit });
  }
  if (lines.some((l) => !Number.isInteger(l.debit ?? 0) || !Number.isInteger(l.credit ?? 0) || ((l.debit ?? 0) > 0 && (l.credit ?? 0) > 0)))
    throw badRequest('Each line has either a debit or a credit, in whole paise.');

  const existing = await db.query<{ id: string; number: string }>('SELECT id, number FROM journal_entries WHERE idempotency_key = $1', [
    j.idempotencyKey,
  ]);
  if (existing.rows[0]) {
    postings.inc({ source: j.sourceType, outcome: 'duplicate' });
    return { ...existing.rows[0], duplicate: true };
  }
  const date = j.date ?? new Date().toISOString().slice(0, 10);
  const period = date.slice(0, 7);
  const p = await db.query<{ status: string }>(
    `INSERT INTO fiscal_periods (org_id, period) VALUES ($1, $2) ON CONFLICT (org_id, period) DO UPDATE SET period = EXCLUDED.period RETURNING status`,
    [j.orgId, period],
  );
  if (p.rows[0].status !== 'open') throw conflict('PERIOD_CLOSED', `The accounting period ${period} is closed.`);

  const number = await docNumber(db, 'JE');
  const { rows } = await db.query<{ id: string }>(
    `INSERT INTO journal_entries (org_id, branch_id, number, entry_date, period, source_type, source_id, memo, reversal_of, idempotency_key, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [j.orgId, j.branchId ?? null, number, date, period, j.sourceType, j.sourceId ?? null, j.memo, j.reversalOf ?? null, j.idempotencyKey, j.createdBy ?? null],
  );
  for (const l of lines)
    await db.query(
      `INSERT INTO journal_lines (entry_id, org_id, account_code, debit_cents, credit_cents, memo) VALUES ($1,$2,$3,$4,$5,$6)`,
      [rows[0].id, j.orgId, l.account, l.debit ?? 0, l.credit ?? 0, l.memo ?? null],
    );
  postings.inc({ source: j.sourceType, outcome: 'posted' });
  return { id: rows[0].id, number, duplicate: false };
}

/** Reverses an entry by posting its mirror image (the ledger is append-only). One reversal per entry. */
export async function reverseJournal(db: Db, entryId: string, memo: string, createdBy?: string | null) {
  const { rows: e } = await db.query('SELECT * FROM journal_entries WHERE id = $1', [entryId]);
  if (!e[0]) throw unprocessable('JOURNAL_NOT_FOUND', 'Journal entry not found.');
  const { rows: lines } = await db.query('SELECT account_code, debit_cents, credit_cents FROM journal_lines WHERE entry_id = $1', [entryId]);
  return postJournal(db, {
    orgId: e[0].org_id,
    branchId: e[0].branch_id,
    sourceType: 'reversal',
    sourceId: e[0].source_id,
    memo: `Reversal of ${e[0].number}: ${memo}`,
    idempotencyKey: `reversal:${entryId}`,
    reversalOf: entryId,
    createdBy,
    lines: lines.map((l) => ({ account: l.account_code, debit: Number(l.credit_cents), credit: Number(l.debit_cents) })),
  });
}
