'use client';

import { useSession } from '@/components/providers/SessionContext';
import { StatusBadge } from '@/components/ui/Badge';
import { ErrorLine, ListPage } from '@/components/ui/ListPage';
import { inr } from '@/lib/format';
import { useAction } from '@/lib/queries';

interface So { id: string; number: string; status: string; total_cents: string; customer_name: string; invoice_id: string | null }

export default function Sales() {
  const { role } = useSession();
  const act = useAction('POST');
  return (
    <>
      <ListPage<So> title="Sales orders" description="Order → delivery (stock out + cost of sales) → invoice → receipt." path="sales/sales-orders" empty="No sales orders." columns={[
        { head: 'Number', cell: (r) => r.number }, { head: 'Customer', cell: (r) => r.customer_name }, { head: 'Total', cell: (r) => inr(r.total_cents) },
        { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
        { head: '', cell: (r) => r.status === 'confirmed' && role === 'warehouse_operator'
          ? <button className="text-indigo-700 underline" onClick={() => act.mutate({ path: `sales/sales-orders/${r.id}/deliver` })}>Deliver</button>
          : r.status === 'delivered' && (role === 'sales_user' || role === 'finance_officer')
            ? <button className="text-indigo-700 underline" onClick={() => act.mutate({ path: `sales/sales-orders/${r.id}/invoice` })}>Create invoice</button> : null },
      ]} />
      <ErrorLine error={act.error} />
    </>
  );
}
