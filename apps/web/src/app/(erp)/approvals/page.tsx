'use client';

import { useState } from 'react';
import { PageHeader } from '@/components/layout/PageHeader';
import { DataTable } from '@/components/ui/DataTable';
import { ErrorLine } from '@/components/ui/ListPage';
import { inr } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';

interface Row { id: string; number: string; vendor_name: string; requested_by: string; amount_cents: string; step: number; within_limit: boolean }

export default function Approvals() {
  const q = useData<Row[]>('procurement/approvals');
  const act = useAction('POST');
  const [comment, setComment] = useState('');
  return (
    <>
      <PageHeader title="Approvals" description="Purchase orders waiting for you. You can't approve your own, or above your limit." />
      <label className="mb-2 block text-sm">Comment (required to reject) <input className="ml-2 rounded border border-slate-300 px-2 py-1" value={comment} onChange={(e) => setComment(e.target.value)} /></label>
      <DataTable caption="Pending approvals" query={q} rowKey={(r) => r.id} empty="Nothing is waiting for your approval." columns={[
        { head: 'PO', cell: (r) => r.number }, { head: 'Vendor', cell: (r) => r.vendor_name }, { head: 'Requested by', cell: (r) => r.requested_by },
        { head: 'Amount', cell: (r) => inr(r.amount_cents) }, { head: 'Step', cell: (r) => r.step },
        { head: '', cell: (r) => (
          <span className="space-x-3">
            <button className="text-green-700 underline disabled:opacity-50" disabled={!r.within_limit} onClick={() => act.mutate({ path: `procurement/approvals/${r.id}/decision`, body: { decision: 'approved', comment: comment || undefined } })}>Approve</button>
            <button className="text-red-700 underline" onClick={() => act.mutate({ path: `procurement/approvals/${r.id}/decision`, body: { decision: 'rejected', comment } })}>Reject</button>
          </span>) },
      ]} />
      <ErrorLine error={act.error} />
    </>
  );
}
