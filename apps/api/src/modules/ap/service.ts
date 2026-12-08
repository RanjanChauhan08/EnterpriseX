import { env } from '../../config/env.js';
import { withTransaction } from '../../db/tx.js';
import type { Db } from '../../db/pool.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { ACC, faultAt, lineTax } from '../../lib/erp.js';
import { conflict, notFound, unprocessable } from '../../lib/errors.js';
import { emit } from '../../lib/outbox.js';
import { assertBranch, type Scope } from '../../lib/scope.js';
import { assertTransition, VENDOR_INVOICE } from '../../lib/state.js';
import { postJournal } from '../finance/ledger.js';
import { getPo } from '../procurement/service.js';

export interface InvoiceInput {
  poId: string;
  invoiceNumber: string;
  invoiceDate: string;
  lines: { poLineId: string; qty: number; unitPriceCents: number }[];
  taxCents?: number; // as printed by the vendor; must match the computed tax within ₹1
  documentKey?: string;
}

/**
 * Three-way match (PO price, received quantity, invoiced quantity). Each line may bill at most what was
 * received and not yet invoiced, at the PO price within MATCH_PRICE_TOLERANCE_BPS.
 */
export function threeWayMatch(
  poLines: Map<string, { qty: number; received: number; invoiced: number; price: number; rate: number }>,
  lines: InvoiceInput['lines'],
  statedTax?: number,
) {
  const issues: { poLineId?: string; code: string; detail: string }[] = [];
  let subtotal = 0;
  let tax = 0;
  let poValue = 0;
  for (const l of lines) {
    const p = poLines.get(l.poLineId);
    if (!p) { issues.push({ poLineId: l.poLineId, code: 'UNKNOWN_LINE', detail: 'Not a line of this PO' }); continue; }
    const open = p.received - p.invoiced;
    if (l.qty > open + 1e-9) issues.push({ poLineId: l.poLineId, code: 'QTY_NOT_RECEIVED', detail: `Invoiced ${l.qty}, received and not yet invoiced ${open}` });
    const variance = Math.abs(l.unitPriceCents - p.price) * 10_000;
    if (variance > p.price * env.MATCH_PRICE_TOLERANCE_BPS) issues.push({ poLineId: l.poLineId, code: 'PRICE_VARIANCE', detail: `Invoice price ${l.unitPriceCents} vs PO ${p.price}` });
    const t = lineTax(l.qty, l.unitPriceCents, p.rate);
    subtotal += t.net;
    tax += t.tax;
    poValue += Math.round(l.qty * p.price);
  }
  if (statedTax !== undefined && Math.abs(statedTax - tax) > 100) issues.push({ code: 'TAX_MISMATCH', detail: `Stated tax ${statedTax}, computed ${tax}` });
  return { matched: issues.length === 0, issues, subtotal, tax, total: subtotal + tax, poValue };
}

async function postInvoiceLedger(tx: Db, who: Actor, inv: { id: string; org_id: string; vendor_invoice_number: string; subtotal: number; tax: number; poValue: number; branchId: string; date: string }) {
  const variance = inv.subtotal - inv.poValue;
  return postJournal(tx, {
    orgId: inv.org_id, branchId: inv.branchId, date: inv.date, sourceType: 'vendor_invoice', sourceId: inv.id,
    memo: `Vendor invoice ${inv.vendor_invoice_number}`, idempotencyKey: `vinv:${inv.id}`, createdBy: who.actorId,
    lines: [
      { account: ACC.grni, debit: inv.poValue },
      { account: ACC.inputTax, debit: inv.tax },
      variance > 0 ? { account: ACC.priceVariance, debit: variance } : { account: ACC.priceVariance, credit: -variance },
      { account: ACC.ap, credit: inv.subtotal + inv.tax },
    ],
  });
}

/**
 * Registers a vendor invoice and posts it when it matches. Duplicate invoice numbers per vendor are
 * refused by a UNIQUE constraint (not just a check-then-insert), so two concurrent uploads of the same
 * invoice cannot both be booked (INC-2).
 */
export async function createVendorInvoice(scope: Scope, who: Actor, input: InvoiceInput, fault?: string | null, db?: Db) {
  const run = async (tx: Db) => {
    const po = await getPo(tx, scope, input.poId, true);
    const dup = await tx.query(`SELECT id, status FROM vendor_invoices WHERE vendor_id = $1 AND invoice_number = $2`, [po.vendor_id, input.invoiceNumber]);
    if (dup.rows[0]) throw conflict('DUPLICATE_INVOICE', 'This vendor invoice number is already registered.', { invoiceId: dup.rows[0].id, status: dup.rows[0].status });
    const ids = new Set(input.lines.map((l) => l.poLineId));
    if (ids.size !== input.lines.length) throw unprocessable('DUPLICATE_LINE', 'Each PO line may appear once per invoice.');
    const { rows: pls } = await tx.query(`SELECT * FROM po_lines WHERE po_id = $1 FOR UPDATE`, [po.id]);
    const map = new Map(pls.map((p) => [p.id, { qty: Number(p.qty), received: Number(p.received_qty), invoiced: Number(p.invoiced_qty), price: Number(p.unit_price_cents), rate: p.tax_rate_bps }]));
    const m = threeWayMatch(map, input.lines, input.taxCents);
    if (m.issues.some((i) => i.code === 'UNKNOWN_LINE')) throw notFound('PO line');
    const v = await tx.query(`SELECT payment_terms_days FROM vendors WHERE id = $1`, [po.vendor_id]);
    const due = new Date(Date.parse(input.invoiceDate) + v.rows[0].payment_terms_days * 86_400_000).toISOString().slice(0, 10);
    let inv;
    try {
      ({ rows: [inv] } = await tx.query(
        `INSERT INTO vendor_invoices (org_id, vendor_id, po_id, invoice_number, invoice_date, due_date, subtotal_cents, tax_cents, total_cents, status, match_result, document_key, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
        [po.org_id, po.vendor_id, po.id, input.invoiceNumber, input.invoiceDate, due, m.subtotal, m.tax, m.total, m.matched ? 'posted' : 'exception', JSON.stringify(m), input.documentKey ?? null, who.actorId],
      ));
    } catch (err) {
      if ((err as { constraint?: string }).constraint === 'vendor_invoice_unique') throw conflict('DUPLICATE_INVOICE', 'This vendor invoice number is already registered.');
      throw err;
    }
    for (const l of input.lines)
      await tx.query(`INSERT INTO vendor_invoice_lines (invoice_id, po_line_id, qty, unit_price_cents) VALUES ($1,$2,$3,$4)`, [inv.id, l.poLineId, l.qty, l.unitPriceCents]);
    let journal = null;
    faultAt('invoice.after_match', fault);
    if (m.matched) {
      for (const l of input.lines) await tx.query(`UPDATE po_lines SET invoiced_qty = invoiced_qty + $2 WHERE id = $1`, [l.poLineId, l.qty]);
      journal = await postInvoiceLedger(tx, who, { id: inv.id, org_id: po.org_id, vendor_invoice_number: input.invoiceNumber, subtotal: m.subtotal, tax: m.tax, poValue: m.poValue, branchId: po.branch_id, date: input.invoiceDate });
      await tx.query(`UPDATE vendor_invoices SET posted_at = now() WHERE id = $1`, [inv.id]);
    } else {
      await emit(tx, 'invoice.exception', { invoiceId: inv.id });
    }
    await recordAudit(tx, who, { action: m.matched ? 'invoice.posted' : 'invoice.exception', entityType: 'vendor_invoice', entityId: inv.id, branchId: po.branch_id, after: { number: input.invoiceNumber, total: m.total, issues: m.issues } });
    return { ...inv, journal };
  };
  return db ? run(db) : withTransaction(run);
}

/** Finance can accept a price/tax exception with a reason (never a quantity exception: goods must be received). */
export async function resolveException(scope: Scope, who: Actor, invoiceId: string, decision: 'post' | 'cancel', reason: string) {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query(`SELECT vi.*, po.branch_id FROM vendor_invoices vi JOIN purchase_orders po ON po.id = vi.po_id WHERE vi.id = $1 FOR UPDATE OF vi`, [invoiceId]);
    assertBranch(scope, rows[0], 'Invoice');
    const inv = rows[0];
    if (decision === 'cancel') {
      assertTransition(VENDOR_INVOICE, 'invoice', inv.status, 'cancelled');
      await tx.query(`UPDATE vendor_invoices SET status = 'cancelled' WHERE id = $1`, [invoiceId]);
    } else {
      assertTransition(VENDOR_INVOICE, 'invoice', inv.status, 'posted');
      if ((inv.match_result.issues as { code: string }[]).some((i) => i.code === 'QTY_NOT_RECEIVED'))
        throw unprocessable('QTY_NOT_RECEIVED', 'Quantity exceptions cannot be overridden; receive the goods first.');
      const { rows: lines } = await tx.query(`SELECT vil.*, pl.unit_price_cents AS po_price FROM vendor_invoice_lines vil JOIN po_lines pl ON pl.id = vil.po_line_id WHERE invoice_id = $1`, [invoiceId]);
      let poValue = 0;
      for (const l of lines) {
        poValue += Math.round(Number(l.qty) * Number(l.po_price));
        await tx.query(`UPDATE po_lines SET invoiced_qty = invoiced_qty + $2 WHERE id = $1`, [l.po_line_id, l.qty]);
      }
      await postInvoiceLedger(tx, who, { id: inv.id, org_id: inv.org_id, vendor_invoice_number: inv.invoice_number, subtotal: Number(inv.subtotal_cents), tax: Number(inv.tax_cents), poValue, branchId: inv.branch_id, date: inv.invoice_date.toISOString?.().slice(0, 10) ?? String(inv.invoice_date) });
      await tx.query(`UPDATE vendor_invoices SET status = 'posted', posted_at = now() WHERE id = $1`, [invoiceId]);
    }
    await recordAudit(tx, who, { action: `invoice.exception_${decision}`, entityType: 'vendor_invoice', entityId: invoiceId, branchId: inv.branch_id, after: { reason } });
    return { id: invoiceId, status: decision === 'post' ? 'posted' : 'cancelled' };
  });
}

/** Pays (part of) a posted vendor invoice: Dr AP / Cr Bank. The key makes a double-click pay once. */
export async function payVendorInvoice(scope: Scope, who: Actor, invoiceId: string, p: { amountCents: number; method: string; reference: string; paymentDate?: string; idempotencyKey: string }, fault?: string | null, db?: Db) {
  const run = async (tx: Db) => {
    const prior = await tx.query(`SELECT * FROM payments WHERE idempotency_key = $1`, [p.idempotencyKey]);
    if (prior.rows[0]) return { ...prior.rows[0], replayed: true };
    const { rows } = await tx.query(`SELECT vi.*, po.branch_id FROM vendor_invoices vi JOIN purchase_orders po ON po.id = vi.po_id WHERE vi.id = $1 FOR UPDATE OF vi`, [invoiceId]);
    assertBranch(scope, rows[0], 'Invoice');
    const inv = rows[0];
    if (!['posted', 'partially_paid'].includes(inv.status)) throw conflict('INVOICE_NOT_PAYABLE', `A ${inv.status} invoice cannot be paid.`);
    const open = Number(inv.total_cents) - Number(inv.paid_cents);
    if (p.amountCents > open) throw unprocessable('OVERPAYMENT', 'The amount is more than the open balance.', { openCents: open });
    const date = p.paymentDate ?? new Date().toISOString().slice(0, 10);
    const { rows: pay } = await tx.query(
      `INSERT INTO payments (org_id, direction, vendor_invoice_id, amount_cents, payment_date, method, reference, idempotency_key, created_by) VALUES ($1,'outgoing',$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [inv.org_id, invoiceId, p.amountCents, date, p.method, p.reference, p.idempotencyKey, who.actorId],
    );
    const je = await postJournal(tx, { orgId: inv.org_id, branchId: inv.branch_id, date, sourceType: 'payment', sourceId: pay[0].id, memo: `Payment ${p.reference} for ${inv.invoice_number}`, idempotencyKey: `pay:${pay[0].id}`, createdBy: who.actorId, lines: [{ account: ACC.ap, debit: p.amountCents }, { account: ACC.bank, credit: p.amountCents }] });
    const status = p.amountCents === open ? 'paid' : 'partially_paid';
    assertTransition(VENDOR_INVOICE, 'invoice', inv.status, status);
    await tx.query(`UPDATE vendor_invoices SET paid_cents = paid_cents + $2, status = $3 WHERE id = $1`, [invoiceId, p.amountCents, status]);
    faultAt('payment.before_commit', fault);
    await emit(tx, 'payment.made', { paymentId: pay[0].id });
    await recordAudit(tx, who, { action: 'payment.made', entityType: 'vendor_invoice', entityId: invoiceId, branchId: inv.branch_id, after: { amount: p.amountCents, journal: je.number, status } });
    return { ...pay[0], journal: je, invoiceStatus: status, replayed: false };
  };
  return db ? run(db) : withTransaction(run);
}

/** Compensation: voids an UNPAID posted invoice (reversing journal, frees the invoiced quantity). */
export async function voidVendorInvoice(scope: Scope, who: Actor, invoiceId: string, reason: string) {
  return withTransaction(async (tx) => {
    const { rows } = await tx.query(`SELECT vi.*, po.branch_id FROM vendor_invoices vi JOIN purchase_orders po ON po.id = vi.po_id WHERE vi.id = $1 FOR UPDATE OF vi`, [invoiceId]);
    assertBranch(scope, rows[0], 'Invoice');
    const inv = rows[0];
    if (inv.status === 'cancelled') return { id: invoiceId, status: 'cancelled', replayed: true };
    if (Number(inv.paid_cents) > 0) throw conflict('INVOICE_PAID', 'A paid invoice cannot be voided; record a vendor credit instead.');
    assertTransition(VENDOR_INVOICE, 'invoice', inv.status, 'cancelled');
    if (inv.status === 'posted') {
      const { rows: lines } = await tx.query(`SELECT po_line_id, qty FROM vendor_invoice_lines WHERE invoice_id = $1`, [invoiceId]);
      for (const l of lines) await tx.query(`UPDATE po_lines SET invoiced_qty = invoiced_qty - $2 WHERE id = $1`, [l.po_line_id, l.qty]);
      const je = await tx.query(`SELECT id FROM journal_entries WHERE idempotency_key = $1`, [`vinv:${invoiceId}`]);
      const { reverseJournal } = await import('../finance/ledger.js');
      if (je.rows[0]) await reverseJournal(tx, je.rows[0].id, reason, who.actorId);
    }
    await tx.query(`UPDATE vendor_invoices SET status = 'cancelled' WHERE id = $1`, [invoiceId]);
    await recordAudit(tx, who, { action: 'invoice.voided', entityType: 'vendor_invoice', entityId: invoiceId, branchId: inv.branch_id, after: { reason } });
    return { id: invoiceId, status: 'cancelled', replayed: false };
  });
}
