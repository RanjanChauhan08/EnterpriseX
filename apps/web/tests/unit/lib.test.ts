import { describe, expect, it } from 'vitest';
import { canAccess, homeFor } from '@/lib/auth/roles';
import { inr } from '@/lib/format';
import { navFor } from '@/lib/navigation';

describe('role-aware navigation', () => {
  it('shows only permitted pages', () => {
    expect(navFor('warehouse_operator').map((n) => n.href)).toContain('/receiving');
    expect(navFor('sales_user').map((n) => n.href)).not.toContain('/invoices');
    expect(navFor('erp_admin').map((n) => n.href)).toContain('/users');
  });
  it('blocks pages outside the role', () => {
    expect(canAccess('procurement_officer', '/approvals')).toBe(false);
    expect(canAccess('finance_officer', '/invoices')).toBe(true);
    expect(homeFor('sales_user')).toBe('/dashboard');
  });
  it('formats paise as rupees', () => expect(inr(123456)).toBe('₹1,234.56'));
});
