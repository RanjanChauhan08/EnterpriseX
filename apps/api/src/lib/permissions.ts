/**
 * Role-based access (least privilege): "may this ROLE ever do X?". Whether the user may do it to THIS
 * branch, department or warehouse, and up to which amount, is decided by lib/scope.ts.
 */
export const ROLES = ['procurement_officer', 'warehouse_operator', 'sales_user', 'finance_officer', 'department_manager', 'erp_admin'] as const;
export type Role = (typeof ROLES)[number];

const ALL = ROLES;
const PERMISSIONS = {
  'items:read': ALL,
  'vendors:read': ['procurement_officer', 'finance_officer', 'department_manager', 'erp_admin'],
  'vendors:manage': ['procurement_officer', 'erp_admin'],
  'customers:read': ['sales_user', 'finance_officer', 'department_manager', 'erp_admin'],
  'customers:manage': ['sales_user', 'erp_admin'],
  'items:manage': ['procurement_officer', 'erp_admin'],
  'po:read': ['procurement_officer', 'warehouse_operator', 'finance_officer', 'department_manager', 'erp_admin'],
  'po:create': ['procurement_officer'],
  'approvals:decide': ['department_manager', 'finance_officer'],
  'grn:post': ['warehouse_operator'],
  'grn:reverse': ['warehouse_operator', 'finance_officer'],
  'stock:read': ['warehouse_operator', 'sales_user', 'procurement_officer', 'finance_officer', 'department_manager', 'erp_admin'],
  'stock:adjust': ['warehouse_operator'],
  'ap:invoice': ['finance_officer'],
  'payments:make': ['finance_officer'],
  'so:read': ['sales_user', 'warehouse_operator', 'finance_officer', 'department_manager', 'erp_admin'],
  'so:create': ['sales_user'],
  'so:deliver': ['warehouse_operator'],
  'ar:invoice': ['sales_user', 'finance_officer'],
  'receipts:record': ['finance_officer'],
  'ledger:read': ['finance_officer', 'department_manager', 'erp_admin'],
  'ledger:post': ['finance_officer'],
  'periods:manage': ['finance_officer'],
  'reports:read': ['finance_officer', 'department_manager', 'erp_admin'],
  'workflows:run': ['procurement_officer', 'finance_officer', 'erp_admin'],
  'users:manage': ['erp_admin'],
  'org:read': ALL,
  'audit:read': ['erp_admin', 'finance_officer'],
  'jobs:manage': ['erp_admin'],
  'ai:use': ALL,
  'ai:admin': ['erp_admin'],
  'agent:run': ['procurement_officer', 'finance_officer', 'department_manager'],
} as const satisfies Record<string, readonly Role[]>;

export type Permission = keyof typeof PERMISSIONS;

export function can(role: Role, permission: Permission): boolean {
  return (PERMISSIONS[permission] as readonly Role[]).includes(role);
}
export const permissionsFor = (role: Role) => (Object.keys(PERMISSIONS) as Permission[]).filter((p) => can(role, p));
export const permissionMatrix = () => PERMISSIONS;
