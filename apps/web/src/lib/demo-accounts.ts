/** Synthetic demo accounts (shown on the login page only when SHOW_DEMO_ACCOUNTS=true). */
export const DEMO_ACCOUNTS = [
  { email: 'procurement@enterprisex.test', role: 'Procurement officer (BLR, IT)' },
  { email: 'manager.it@enterprisex.test', role: 'Department manager (IT)' },
  { email: 'warehouse@enterprisex.test', role: 'Warehouse operator (WBLR1)' },
  { email: 'sales@enterprisex.test', role: 'Sales user' },
  { email: 'finance@enterprisex.test', role: 'Finance officer (all branches, MFA)' },
  { email: 'admin@enterprisex.test', role: 'ERP administrator (MFA)' },
] as const;
export const DEMO_PASSWORD = 'Password123!';
