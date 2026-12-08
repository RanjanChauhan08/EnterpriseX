export const ROLES = ['procurement_officer', 'warehouse_operator', 'sales_user', 'finance_officer', 'department_manager', 'erp_admin'] as const;
export type Role = (typeof ROLES)[number];
export const isRole = (v: unknown): v is Role => typeof v === 'string' && (ROLES as readonly string[]).includes(v);
export const ROLE_LABELS: Record<Role, string> = {
  procurement_officer: 'Procurement officer',
  warehouse_operator: 'Warehouse operator',
  sales_user: 'Sales user',
  finance_officer: 'Finance officer',
  department_manager: 'Department manager',
  erp_admin: 'ERP administrator',
};
export const homeFor = (_role: Role) => '/dashboard';

/** Pages and the roles that may open them. The API enforces the same rules on every call. */
export const PAGES: { href: string; label: string; roles: Role[] }[] = [
  { href: '/dashboard', label: 'Dashboard', roles: [...ROLES] },
  { href: '/purchase-orders', label: 'Purchase orders', roles: ['procurement_officer', 'warehouse_operator', 'finance_officer', 'department_manager', 'erp_admin'] },
  { href: '/approvals', label: 'Approvals', roles: ['department_manager', 'finance_officer'] },
  { href: '/receiving', label: 'Goods receipt', roles: ['warehouse_operator'] },
  { href: '/stock', label: 'Stock', roles: ['warehouse_operator', 'sales_user', 'procurement_officer', 'finance_officer', 'department_manager', 'erp_admin'] },
  { href: '/sales', label: 'Sales orders', roles: ['sales_user', 'warehouse_operator', 'finance_officer', 'department_manager', 'erp_admin'] },
  { href: '/invoices', label: 'Vendor invoices', roles: ['finance_officer'] },
  { href: '/journals', label: 'Journals', roles: ['finance_officer', 'department_manager', 'erp_admin'] },
  { href: '/reports', label: 'Reports', roles: ['finance_officer', 'department_manager', 'erp_admin'] },
  { href: '/assistant', label: 'AI assistant', roles: [...ROLES] },
  { href: '/users', label: 'Users & audit', roles: ['erp_admin'] },
];
const matches = (p: string, prefix: string) => p === prefix || p.startsWith(`${prefix}/`);
export const isProtectedPath = (p: string) => PAGES.some((x) => matches(p, x.href));
export const canAccess = (role: Role, p: string) => {
  const page = PAGES.find((x) => matches(p, x.href));
  return !page || page.roles.includes(role);
};
