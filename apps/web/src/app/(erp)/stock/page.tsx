'use client';

import { PageHeader } from '@/components/layout/PageHeader';
import { DataTable } from '@/components/ui/DataTable';
import { inr } from '@/lib/format';
import { useData } from '@/lib/queries';

interface Row { item_id: string; warehouse_id: string; sku: string; name: string; warehouse: string; qty: number; value_cents: string; reorder_level: number }

export default function Stock() {
  const q = useData<Row[]>('inventory/stock');
  return (
    <>
      <PageHeader title="Stock" description="Quantity and moving-average value per item and warehouse." />
      <DataTable caption="Stock levels" query={q} rowKey={(r) => `${r.item_id}${r.warehouse_id}`} empty="No stock." columns={[
        { head: 'SKU', cell: (r) => r.sku }, { head: 'Item', cell: (r) => r.name }, { head: 'Warehouse', cell: (r) => r.warehouse },
        { head: 'Qty', cell: (r) => <span className={r.qty <= r.reorder_level ? 'font-semibold text-red-700' : ''}>{r.qty}</span> },
        { head: 'Reorder at', cell: (r) => r.reorder_level }, { head: 'Value', cell: (r) => inr(r.value_cents) },
      ]} />
    </>
  );
}
