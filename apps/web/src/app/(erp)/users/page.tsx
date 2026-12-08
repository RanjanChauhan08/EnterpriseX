'use client';

import { PageHeader } from '@/components/layout/PageHeader';
import { DataTable } from '@/components/ui/DataTable';
import { ListPage } from '@/components/ui/ListPage';
import { label, formatDateTime } from '@/lib/format';
import { useData } from '@/lib/queries';

interface U { id: string; email: string; full_name: string; role: string; approval_limit_cents: string; warehouses: string[]; disabled_at: string | null }
interface A { id: string; action: string; entity_type: string; actor_email: string | null; created_at: string }

export default function Users() {
  const users = useData<U[]>('admin/users');
  return (
    <div className="space-y-6">
      <PageHeader title="Users & audit trail" />
      <DataTable caption="Users" query={users} rowKey={(u) => u.id} empty="No users." columns={[
        { head: 'Name', cell: (u) => u.full_name }, { head: 'Email', cell: (u) => u.email }, { head: 'Role', cell: (u) => label(u.role) },
        { head: 'Warehouses', cell: (u) => u.warehouses.join(', ') || '—' }, { head: 'Status', cell: (u) => (u.disabled_at ? 'Disabled' : 'Active') },
      ]} />
      <ListPage<A> title="Audit trail" path="audit" empty="No events." columns={[
        { head: 'When', cell: (a) => formatDateTime(a.created_at) }, { head: 'Who', cell: (a) => a.actor_email ?? 'system' }, { head: 'Action', cell: (a) => a.action }, { head: 'On', cell: (a) => label(a.entity_type) },
      ]} />
    </div>
  );
}
