'use client';

import { PageHeader } from '@/components/layout/PageHeader';
import { DataTable } from '@/components/ui/DataTable';
import { StatusBadge } from '@/components/ui/Badge';
import { ErrorLine } from '@/components/ui/ListPage';
import { inr } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';

interface Po { id: string; number: string; vendor_name: string; total_cents: string; status: string }
interface Detail { lines: { id: string; qty: string; received_qty: string }[] }

export default function Receiving() {
  const q = useData<Po[]>('procurement/purchase-orders?status=approved&limit=50');
  const grn = useAction('POST', { idempotent: true });
  const receiveAll = async (id: string) => {
    const { bff } = await import('@/lib/bff');
    const d = (await bff<{ data: Detail }>(`procurement/purchase-orders/${id}`)).data;
    grn.mutate({ path: 'inventory/goods-receipts', body: { poId: id, lines: d.lines.filter((l) => Number(l.qty) > Number(l.received_qty)).map((l) => ({ poLineId: l.id, qty: Number(l.qty) - Number(l.received_qty) })) } });
  };
  return (
    <>
      <PageHeader title="Goods receipt" description="Receiving posts stock and the accounting entry together; if either fails, neither is kept." />
      <DataTable caption="Approved purchase orders" query={{ ...q, data: q.data }} rowKey={(r) => r.id} empty="No approved purchase orders awaiting goods." columns={[
        { head: 'PO', cell: (r) => r.number }, { head: 'Vendor', cell: (r) => r.vendor_name }, { head: 'Total', cell: (r) => inr(r.total_cents) },
        { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
        { head: '', cell: (r) => <button className="text-indigo-700 underline" disabled={grn.isPending} onClick={() => void receiveAll(r.id)}>Receive all remaining</button> },
      ]} />
      <ErrorLine error={grn.error} />
      {grn.isSuccess && <p className="mt-2 text-sm text-green-800">Goods receipt posted.</p>}
    </>
  );
}
