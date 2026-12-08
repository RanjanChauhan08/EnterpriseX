import type { Db } from '../db/pool.js';
import { AppError } from './errors.js';

/** Fixed account codes used by automatic postings (seeded per organization; see docs/data-model.md). */
export const ACC = {
  bank: '1100',
  ar: '1200',
  inventory: '1300',
  inputTax: '1400',
  ap: '2000',
  grni: '2100', // goods received, not invoiced
  outputTax: '2200',
  equity: '3000',
  revenue: '4000',
  cogs: '5000',
  stockAdjustment: '5200',
  priceVariance: '5300',
} as const;

/** Line tax in paise, rounded half-up per line (the finance service uses the same rule). */
export const lineTax = (qty: number, unitCents: number, rateBps: number) => {
  const net = Math.round(qty * unitCents);
  return { net, tax: Math.round((net * rateBps) / 10_000) };
};

export function totals(lines: { qty: number; unitPriceCents: number; taxRateBps: number }[]) {
  let subtotal = 0;
  let tax = 0;
  for (const l of lines) {
    const t = lineTax(l.qty, l.unitPriceCents, l.taxRateBps);
    subtotal += t.net;
    tax += t.tax;
  }
  return { subtotal, tax, total: subtotal + tax };
}

/** Human-readable document numbers: PO-000123. Gaps are fine; uniqueness is what matters. */
export async function docNumber(db: Db, prefix: string) {
  const { rows } = await db.query<{ n: string }>(`SELECT nextval('doc_numbers')::text AS n`);
  return `${prefix}-${rows[0].n.padStart(6, '0')}`;
}

/**
 * Fault injection for the capstone and incident drills. Enabled only when FAULT_INJECTION=true (never in
 * production config). The evaluator names a point, e.g. X-Inject-Fault: grn.after_stock.
 */
export const FAULT_POINTS = ['grn.after_stock', 'invoice.after_match', 'p2p.after_receipt', 'p2p.after_invoice', 'payment.before_commit'] as const;
export type FaultPoint = (typeof FAULT_POINTS)[number];
export function faultAt(point: FaultPoint, requested?: string | null) {
  if (process.env.FAULT_INJECTION !== 'true' || !requested) return;
  if (requested.split(',').map((s) => s.trim()).includes(point))
    throw new AppError(500, 'INJECTED_FAULT', `Injected failure at ${point}.`, { point });
}
