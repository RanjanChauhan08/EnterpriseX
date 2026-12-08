'use client';

import { ListPage } from '@/components/ui/ListPage';
import { formatDate, inr } from '@/lib/format';

interface J { id: string; number: string; entry_date: string; source_type: string; memo: string; amount_cents: string }

export default function Journals() {
  return (
    <ListPage<J> title="Journal entries" description="The ledger is append-only and every entry balances; corrections are reversing entries." path="finance/journals" empty="No journal entries." columns={[
      { head: 'Number', cell: (r) => r.number }, { head: 'Date', cell: (r) => formatDate(r.entry_date) }, { head: 'Source', cell: (r) => r.source_type.replace(/_/g, ' ') },
      { head: 'Memo', cell: (r) => r.memo }, { head: 'Amount', cell: (r) => inr(r.amount_cents) },
    ]} />
  );
}
