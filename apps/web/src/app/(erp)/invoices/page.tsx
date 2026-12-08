'use client';

import { StatusBadge } from '@/components/ui/Badge';
import { ErrorLine, ListPage } from '@/components/ui/ListPage';
import { formatDate, inr } from '@/lib/format';
import { useAction } from '@/lib/queries';

interface Inv { id: string; invoice_number: string; vendor_name: string; po_number: string; status: string; total_cents: string; paid_cents: string; due_date: string; match_result: { issues: { code: string; detail: string }[] } | null }

export default function Invoices() {
  const act = useAction<unknown>('POST', { idempotent: true });
  return (
    <>
      <ListPage<Inv> title="Vendor invoices" description="Three-way match: PO price, received quantity, invoiced quantity. Paying asks for your password again." path="ap/vendor-invoices" empty="No vendor invoices." columns={[
        { head: 'Invoice', cell: (r) => r.invoice_number }, { head: 'Vendor', cell: (r) => r.vendor_name }, { head: 'PO', cell: (r) => r.po_number },
        { head: 'Total', cell: (r) => inr(r.total_cents) }, { head: 'Paid', cell: (r) => inr(r.paid_cents) }, { head: 'Due', cell: (r) => formatDate(r.due_date) },
        { head: 'Status', cell: (r) => <><StatusBadge status={r.status} />{r.match_result?.issues.length ? <div className="text-xs text-red-700">{r.match_result.issues.map((i) => i.detail).join('; ')}</div> : null}</> },
        { head: '', cell: (r) => r.status === 'exception'
          ? <span className="space-x-2"><button className="text-indigo-700 underline" onClick={() => act.mutate({ path: `ap/vendor-invoices/${r.id}/resolve`, body: { decision: 'post', reason: 'Accepted by finance after review' } })}>Accept</button><button className="text-red-700 underline" onClick={() => act.mutate({ path: `ap/vendor-invoices/${r.id}/resolve`, body: { decision: 'cancel', reason: 'Rejected by finance' } })}>Cancel</button></span>
          : r.status === 'posted' || r.status === 'partially_paid'
            ? <button className="text-indigo-700 underline" onClick={() => act.mutate({ path: `ap/vendor-invoices/${r.id}/payments`, body: { amountCents: Number(r.total_cents) - Number(r.paid_cents), method: 'bank_transfer', reference: `PAY-${r.invoice_number}`.slice(0, 40) } })}>Pay in full</button> : null },
      ]} />
      <ErrorLine error={act.error} />
    </>
  );
}
