'use client';

import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Card';
import { QueryState } from '@/components/ui/QueryState';
import { inr } from '@/lib/format';
import { useData } from '@/lib/queries';

type Dash = Record<string, unknown> & { vendors?: { name: string; orders: number; spend_cents: string }[] };
const money = new Set(['spend_30d_cents', 'stock_value_cents', 'sales_30d_cents', 'payables_cents', 'receivables_cents', 'bank_cents']);
const title: Record<string, string> = { procurement: 'Procurement', inventory: 'Inventory', sales: 'Sales', finance: 'Finance', approvals: 'Approvals', vendors: 'Top vendors' };

export default function Dashboard() {
  const q = useData<Dash>('dashboard');
  return (
    <>
      <PageHeader title="Dashboard" description="Only the modules your role may see are shown." />
      <QueryState isLoading={q.isLoading} error={q.error}>
        <div className="grid gap-4 md:grid-cols-2">
          {Object.entries(q.data ?? {}).map(([k, v]) => (
            <Card key={k} title={title[k] ?? k}>
              {Array.isArray(v) ? (
                <ul className="text-sm">{v.map((x: { name: string; orders: number; spend_cents: string }) => <li key={x.name} className="flex justify-between"><span>{x.name}</span><span>{x.orders} POs · {inr(x.spend_cents)}</span></li>)}</ul>
              ) : (
                <dl className="grid grid-cols-2 gap-2 text-sm">
                  {Object.entries(v as Record<string, unknown>).map(([f, n]) => (
                    <div key={f} className="contents"><dt className="text-slate-500">{f.replace(/_cents$/, '').replace(/_/g, ' ')}</dt><dd className="font-medium">{money.has(f) ? inr(n as string) : String(n)}</dd></div>
                  ))}
                </dl>
              )}
            </Card>
          ))}
        </div>
      </QueryState>
    </>
  );
}
