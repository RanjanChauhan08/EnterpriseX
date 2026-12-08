'use client';

import { PageHeader } from '@/components/layout/PageHeader';
import { Card } from '@/components/ui/Card';
import { QueryState } from '@/components/ui/QueryState';
import { inr } from '@/lib/format';
import { useData } from '@/lib/queries';

interface Tb { rows: { code: string; name: string; debitCents: number; creditCents: number }[]; totalDebitCents: number; totalCreditCents: number; balanced: boolean }
interface Pl { totalRevenueCents: number; totalExpensesCents: number; netProfitCents: number }
interface Integrity { ok: boolean; checks: { id: string; ok: boolean }[] }

export default function Reports() {
  const tb = useData<Tb>('finance/reports/trial-balance');
  const pl = useData<Pl>('finance/reports/profit-and-loss');
  const ig = useData<Integrity>('finance/integrity');
  return (
    <>
      <PageHeader title="Reports" description="Computed by the finance service from ledger balances." />
      <div className="grid gap-4 md:grid-cols-2">
        <Card title="Profit and loss"><QueryState isLoading={pl.isLoading} error={pl.error}>{pl.data && <dl className="grid grid-cols-2 text-sm"><dt>Revenue</dt><dd>{inr(pl.data.totalRevenueCents)}</dd><dt>Expenses</dt><dd>{inr(pl.data.totalExpensesCents)}</dd><dt className="font-medium">Net profit</dt><dd className="font-medium">{inr(pl.data.netProfitCents)}</dd></dl>}</QueryState></Card>
        <Card title="Integrity checks"><QueryState isLoading={ig.isLoading} error={ig.error}>{ig.data && <ul className="text-sm">{ig.data.checks.map((c) => <li key={c.id}>{c.ok ? '✅' : '❌'} {c.id.replace(/_/g, ' ')}</li>)}</ul>}</QueryState></Card>
      </div>
      <Card title={`Trial balance ${tb.data ? (tb.data.balanced ? '(balanced)' : '(NOT balanced)') : ''}`} className="mt-4">
        <QueryState isLoading={tb.isLoading} error={tb.error}>
          <table className="w-full text-sm"><thead><tr className="text-left text-slate-500"><th>Account</th><th className="text-right">Debit</th><th className="text-right">Credit</th></tr></thead>
            <tbody>{tb.data?.rows.map((r) => <tr key={r.code}><td>{r.code} {r.name}</td><td className="text-right">{r.debitCents ? inr(r.debitCents) : ''}</td><td className="text-right">{r.creditCents ? inr(r.creditCents) : ''}</td></tr>)}
              <tr className="border-t font-medium"><td>Total</td><td className="text-right">{inr(tb.data?.totalDebitCents)}</td><td className="text-right">{inr(tb.data?.totalCreditCents)}</td></tr></tbody></table>
        </QueryState>
      </Card>
    </>
  );
}
