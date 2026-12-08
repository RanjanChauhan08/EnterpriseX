'use client';

import { useState } from 'react';
import { ErrorLine, ListPage } from '@/components/ui/ListPage';
import { StatusBadge } from '@/components/ui/Badge';
import { Card } from '@/components/ui/Card';
import { useSession } from '@/components/providers/SessionContext';
import { inr, formatDateTime } from '@/lib/format';
import { useAction, useData } from '@/lib/queries';

interface Po { id: string; number: string; status: string; total_cents: string; vendor_name: string; department: string; vendor_ack: string | null; created_at: string }
interface Org { warehouses: { id: string; code: string; branch_id: string }[]; departments: { id: string; code: string; name: string; branch_id: string }[] }

function NewPo() {
  const vendors = useData<{ id: string; code: string; name: string }[]>('vendors');
  const items = useData<{ id: string; sku: string; name: string }[]>('items');
  const org = useData<Org>('org');
  const create = useAction('POST', { idempotent: true });
  const [f, setF] = useState({ vendorId: '', departmentId: '', itemId: '', qty: '1', price: '1000' });
  const dept = org.data?.departments.find((d) => d.id === f.departmentId);
  const wh = org.data?.warehouses.find((w) => w.branch_id === dept?.branch_id);
  const sel = 'rounded border border-slate-300 px-2 py-1 text-sm';
  return (
    <Card title="New purchase order">
      <form className="flex flex-wrap items-end gap-2" onSubmit={(e) => { e.preventDefault(); create.mutate({ path: 'procurement/purchase-orders', body: { vendorId: f.vendorId, departmentId: f.departmentId, warehouseId: wh?.id, lines: [{ itemId: f.itemId, qty: Number(f.qty), unitPriceCents: Math.round(Number(f.price) * 100) }] } }); }}>
        <select aria-label="Vendor" required className={sel} value={f.vendorId} onChange={(e) => setF({ ...f, vendorId: e.target.value })}><option value="">Vendor…</option>{vendors.data?.map((v) => <option key={v.id} value={v.id}>{v.code} {v.name}</option>)}</select>
        <select aria-label="Department" required className={sel} value={f.departmentId} onChange={(e) => setF({ ...f, departmentId: e.target.value })}><option value="">Department…</option>{org.data?.departments.map((d) => <option key={d.id} value={d.id}>{d.code} {d.name}</option>)}</select>
        <select aria-label="Item" required className={sel} value={f.itemId} onChange={(e) => setF({ ...f, itemId: e.target.value })}><option value="">Item…</option>{items.data?.map((i) => <option key={i.id} value={i.id}>{i.sku} {i.name}</option>)}</select>
        <input aria-label="Quantity" type="number" min="1" className={`${sel} w-20`} value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} />
        <input aria-label="Unit price in rupees" type="number" min="1" className={`${sel} w-28`} value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} />
        <button className="rounded bg-indigo-600 px-3 py-1.5 text-sm text-white disabled:opacity-60" disabled={create.isPending}>Create draft</button>
      </form>
      <ErrorLine error={create.error} />
    </Card>
  );
}

function Submit({ id }: { id: string }) {
  const a = useAction('POST');
  return <><button className="text-indigo-700 underline" onClick={() => a.mutate({ path: `procurement/purchase-orders/${id}/submit` })}>Submit for approval</button><ErrorLine error={a.error} /></>;
}

export default function PurchaseOrders() {
  const { role } = useSession();
  return (
    <div className="space-y-4">
      {role === 'procurement_officer' && <NewPo />}
      <ListPage<Po> title="Purchase orders" path="procurement/purchase-orders" empty="No purchase orders yet." columns={[
        { head: 'Number', cell: (r) => r.number },
        { head: 'Vendor', cell: (r) => r.vendor_name },
        { head: 'Department', cell: (r) => r.department },
        { head: 'Total', cell: (r) => inr(r.total_cents) },
        { head: 'Status', cell: (r) => <StatusBadge status={r.status} /> },
        { head: 'Vendor ack', cell: (r) => r.vendor_ack ?? '—' },
        { head: 'Created', cell: (r) => formatDateTime(r.created_at) },
        { head: '', cell: (r) => (r.status === 'draft' && role === 'procurement_officer' ? <Submit id={r.id} /> : null) },
      ]} />
    </div>
  );
}
