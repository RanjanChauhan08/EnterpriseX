/**
 * Synthetic demo data. Every person, company, GSTIN and number here is invented. Safe to run repeatedly:
 * it does nothing if the demo organization already exists. All accounts use the password Password123!.
 *
 * Business documents are created through the SAME service functions the API uses (PO -> approval ->
 * goods receipt -> invoice -> payment; sales order -> delivery -> invoice -> receipt), so the seeded
 * ledger, stock ledger and subledgers reconcile exactly like live data (GET /finance/integrity is green).
 */
import bcrypt from 'bcryptjs';
import type { Actor } from '../lib/context.js';
import { loadScope } from '../lib/scope.js';
import { pool } from './pool.js';
import { withTransaction } from './tx.js';

export const DEMO_PASSWORD = 'Password123!';
export const ORG_NAME = 'EnterpriseX Demo Industries Pvt Ltd (synthetic)';

const ACCOUNTS: [string, string, string, boolean][] = [
  ['1100', 'Bank', 'asset', false],
  ['1200', 'Accounts receivable', 'asset', true],
  ['1300', 'Inventory', 'asset', true],
  ['1400', 'Input GST receivable', 'asset', false],
  ['2000', 'Accounts payable', 'liability', true],
  ['2100', 'Goods received not invoiced', 'liability', true],
  ['2200', 'Output GST payable', 'liability', false],
  ['3000', 'Share capital', 'equity', false],
  ['4000', 'Sales revenue', 'revenue', false],
  ['5000', 'Cost of goods sold', 'expense', false],
  ['5100', 'Office expenses', 'expense', false],
  ['5200', 'Stock adjustments', 'expense', false],
  ['5300', 'Purchase price variance', 'expense', false],
];

export const USERS = [
  { email: 'admin@enterprisex.test', name: 'Kavya Menon', role: 'erp_admin' },
  { email: 'finance@enterprisex.test', name: 'Rahul Iyer', role: 'finance_officer', limit: 50_00_000_00 },
  { email: 'procurement@enterprisex.test', name: 'Anita Rao', role: 'procurement_officer', branch: 'BLR', dept: 'IT' },
  { email: 'procurement.del@enterprisex.test', name: 'Vikram Singh', role: 'procurement_officer', branch: 'DEL', dept: 'OPS' },
  { email: 'manager.it@enterprisex.test', name: 'Deepa Nair', role: 'department_manager', branch: 'BLR', dept: 'IT', limit: 10_00_000_00 },
  { email: 'manager.ops@enterprisex.test', name: 'Imran Khan', role: 'department_manager', branch: 'BLR', dept: 'OPS', limit: 5_00_000_00 },
  { email: 'manager.del@enterprisex.test', name: 'Neha Gupta', role: 'department_manager', branch: 'DEL', dept: 'OPS', limit: 5_00_000_00 },
  { email: 'warehouse@enterprisex.test', name: 'Sunil Gowda', role: 'warehouse_operator', branch: 'BLR', warehouses: ['WBLR1'] },
  { email: 'warehouse.del@enterprisex.test', name: 'Pooja Sharma', role: 'warehouse_operator', branch: 'DEL', warehouses: ['WDEL1'] },
  { email: 'sales@enterprisex.test', name: 'Arjun Pillai', role: 'sales_user', branch: 'BLR' },
] as const;

const VENDORS = [
  ['V001', 'Nimbus Computers (synthetic)', '29ABCDE1234F1Z5', 30],
  ['V002', 'Sahyadri Office Supplies (synthetic)', '29PQRSX6789K1Z2', 15],
  ['V003', 'Northline Industrial Traders (synthetic)', '07LMNOP4321Q1Z8', 45],
  ['V004', 'Coastal Packaging Co (synthetic)', '27AAAAA0000A1Z5', 30],
] as const;
const CUSTOMERS = [
  ['C001', 'Brightpath Schools (synthetic)', '29', 20_00_000_00],
  ['C002', 'Meridian Clinics (synthetic)', '29', 10_00_000_00],
  ['C003', 'Kaveri Retail (synthetic)', '07', 0],
] as const;
const ITEMS = [
  ['LAP-14-I5', 'Laptop 14" i5 16GB', 1800, 72_000_00, 5],
  ['MON-24', 'Monitor 24" IPS', 1800, 14_500_00, 5],
  ['CHR-ERG', 'Ergonomic office chair', 1200, 11_000_00, 4],
  ['PAP-A4', 'A4 paper, box of 5 reams', 1200, 1_450_00, 20],
  ['CBL-CAT6', 'Cat6 cable, 305 m', 1800, 9_800_00, 3],
  ['BOX-M', 'Shipping carton, medium (pack of 50)', 500, 2_400_00, 10],
] as const;

async function actorFor(email: string): Promise<[Awaited<ReturnType<typeof loadScope>>, Actor]> {
  const { rows } = await pool.query(`SELECT id, role FROM users WHERE email = $1`, [email]);
  const scope = await loadScope(pool, rows[0].id);
  return [scope, { actorId: rows[0].id, actorRole: rows[0].role, role: rows[0].role, sessionId: 'seed', requestId: 'seed' }];
}

export async function seed() {
  const exists = await pool.query(`SELECT 1 FROM organizations WHERE name = $1`, [ORG_NAME]);
  if (exists.rows[0]) return { skipped: true };
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);

  const ids = await withTransaction(async (db) => {
    const org = (await db.query(`INSERT INTO organizations (name) VALUES ($1) RETURNING id`, [ORG_NAME])).rows[0].id as string;
    const branch: Record<string, string> = {};
    for (const [code, name, state] of [['BLR', 'Bengaluru', '29'], ['DEL', 'New Delhi', '07']])
      branch[code] = (await db.query(`INSERT INTO branches (org_id, code, name, state_code) VALUES ($1,$2,$3,$4) RETURNING id`, [org, code, name, state])).rows[0].id;
    const dept: Record<string, string> = {};
    for (const [b, code, name] of [['BLR', 'IT', 'Information Technology'], ['BLR', 'OPS', 'Operations'], ['DEL', 'OPS', 'Operations']])
      dept[`${b}:${code}`] = (await db.query(`INSERT INTO departments (branch_id, code, name) VALUES ($1,$2,$3) RETURNING id`, [branch[b], code, name])).rows[0].id;
    const wh: Record<string, string> = {};
    for (const [b, code, name] of [['BLR', 'WBLR1', 'Bengaluru Central Warehouse'], ['DEL', 'WDEL1', 'Delhi Warehouse']])
      wh[code] = (await db.query(`INSERT INTO warehouses (branch_id, code, name) VALUES ($1,$2,$3) RETURNING id`, [branch[b], code, name])).rows[0].id;
    for (const [code, name, type, control] of ACCOUNTS) await db.query(`INSERT INTO accounts (org_id, code, name, type, is_control) VALUES ($1,$2,$3,$4,$5)`, [org, code, name, type, control]);
    for (const u of USERS) {
      const x = u as { email: string; name: string; role: string; branch?: string; dept?: string; limit?: number; warehouses?: readonly string[] };
      const { rows } = await db.query(
        `INSERT INTO users (email, full_name, password_hash, role, mfa_enabled, org_id, branch_id, department_id, approval_limit_cents) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [x.email, x.name, hash, x.role, ['finance_officer', 'erp_admin'].includes(x.role), org, x.branch ? branch[x.branch] : null, x.dept ? dept[`${x.branch}:${x.dept}`] : null, x.limit ?? 0],
      );
      for (const w of x.warehouses ?? []) await db.query(`INSERT INTO user_warehouses (user_id, warehouse_id) VALUES ($1,$2)`, [rows[0].id, wh[w]]);
    }
    for (const [code, name, gstin, terms] of VENDORS)
      await db.query(`INSERT INTO vendors (org_id, code, name, email, gstin, payment_terms_days) VALUES ($1,$2,$3,$4,$5,$6)`, [org, code, name, `${code.toLowerCase()}@vendors.example.test`, gstin, terms]);
    for (const [code, name, state, limit] of CUSTOMERS)
      await db.query(`INSERT INTO customers (org_id, code, name, email, state_code, credit_limit_cents) VALUES ($1,$2,$3,$4,$5,$6)`, [org, code, name, `${code.toLowerCase()}@customers.example.test`, state, limit]);
    for (const [sku, name, rate, price, reorder] of ITEMS)
      await db.query(`INSERT INTO items (org_id, sku, name, tax_rate_bps, sale_price_cents, reorder_level) VALUES ($1,$2,$3,$4,$5,$6)`, [org, sku, name, rate, price, reorder]);
    return { org, branch, dept, wh };
  });

  // Opening capital, through the normal ledger.
  const { postJournal } = await import('../modules/finance/ledger.js');
  const [finScope, fin] = await actorFor('finance@enterprisex.test');
  await withTransaction((tx) =>
    postJournal(tx, { orgId: ids.org, sourceType: 'manual', memo: 'Opening share capital (synthetic)', idempotencyKey: 'seed:opening', createdBy: fin.actorId, lines: [{ account: '1100', debit: 1_00_00_000_00 }, { account: '3000', credit: 1_00_00_000_00 }] }),
  );

  const { createPo, submitPo, decideApproval } = await import('../modules/procurement/service.js');
  const { postGoodsReceipt } = await import('../modules/inventory/service.js');
  const { createVendorInvoice, payVendorInvoice } = await import('../modules/ap/service.js');
  const [procScope, proc] = await actorFor('procurement@enterprisex.test');
  const [mgrScope, mgr] = await actorFor('manager.it@enterprisex.test');
  const [whScope, wh] = await actorFor('warehouse@enterprisex.test');
  const item = async (sku: string) => (await pool.query(`SELECT id FROM items WHERE sku = $1`, [sku])).rows[0].id as string;
  const vendor = async (code: string) => (await pool.query(`SELECT id FROM vendors WHERE code = $1`, [code])).rows[0].id as string;
  const approveAll = async (poId: string) => {
    for (;;) {
      const a = await pool.query(`SELECT id, approver_role FROM approvals WHERE entity_id = $1 AND decision IS NULL ORDER BY step LIMIT 1`, [poId]);
      if (!a.rows[0]) return;
      const [s, w] = a.rows[0].approver_role === 'finance_officer' ? [finScope, fin] : [mgrScope, mgr];
      await decideApproval(s, w, a.rows[0].id, 'approved', 'Seed approval');
    }
  };
  const purchase = async (vendorCode: string, lines: [string, number, number][], stage: 'draft' | 'pending' | 'approved' | 'received' | 'invoiced' | 'paid', invNo?: string) => {
    const po = await createPo(procScope, proc, { vendorId: await vendor(vendorCode), warehouseId: ids.wh.WBLR1, departmentId: ids.dept['BLR:IT'], lines: await Promise.all(lines.map(async ([sku, qty, price]) => ({ itemId: await item(sku), qty, unitPriceCents: price }))) });
    if (stage === 'draft') return po;
    await submitPo(procScope, proc, po.id);
    if (stage === 'pending') return po;
    await approveAll(po.id);
    await pool.query(`UPDATE purchase_orders SET vendor_ack = 'acknowledged', vendor_ref = $2 WHERE id = $1`, [po.id, `VP-SEED${po.number.slice(-4)}`]);
    if (stage === 'approved') return po;
    const pl = (await pool.query(`SELECT id, qty, unit_price_cents FROM po_lines WHERE po_id = $1 ORDER BY line_no`, [po.id])).rows;
    await postGoodsReceipt(whScope, wh, { poId: po.id, idempotencyKey: `seed-grn-${po.id}`, lines: pl.map((l) => ({ poLineId: l.id, qty: Number(l.qty) })) });
    if (stage === 'received') return po;
    const inv = await createVendorInvoice(finScope, fin, { poId: po.id, invoiceNumber: invNo!, invoiceDate: new Date().toISOString().slice(0, 10), lines: pl.map((l) => ({ poLineId: l.id, qty: Number(l.qty), unitPriceCents: Number(l.unit_price_cents) })) });
    if (stage === 'paid') await payVendorInvoice(finScope, fin, inv.id, { amountCents: Number(inv.total_cents), method: 'bank_transfer', reference: `NEFT-${invNo}`, idempotencyKey: `seed-pay-${inv.id}` });
    return po;
  };
  await purchase('V001', [['LAP-14-I5', 10, 58_000_00], ['MON-24', 12, 11_200_00]], 'paid', 'NC/2026/0141');
  await purchase('V002', [['PAP-A4', 60, 1_050_00], ['CHR-ERG', 8, 8_400_00]], 'invoiced', 'SOS-8812');
  await purchase('V004', [['BOX-M', 40, 1_700_00], ['CBL-CAT6', 4, 7_300_00]], 'received');
  await purchase('V001', [['LAP-14-I5', 2, 58_500_00]], 'approved');
  await purchase('V002', [['PAP-A4', 30, 1_060_00]], 'pending');
  await purchase('V003', [['CHR-ERG', 2, 8_600_00]], 'draft');

  // Order-to-cash: one paid, one invoiced, one confirmed.
  const { createSalesOrder, deliverSalesOrder, invoiceSalesOrder, recordReceipt } = await import('../modules/sales/service.js');
  const [salesScope, sales] = await actorFor('sales@enterprisex.test');
  const customer = async (code: string) => (await pool.query(`SELECT id FROM customers WHERE code = $1`, [code])).rows[0].id as string;
  const sell = async (code: string, lines: [string, number][], stage: 'confirmed' | 'invoiced' | 'paid', k: string) => {
    const so = await createSalesOrder(salesScope, sales, { customerId: await customer(code), warehouseId: ids.wh.WBLR1, idempotencyKey: `seed-so-${k}`, lines: await Promise.all(lines.map(async ([sku, qty]) => ({ itemId: await item(sku), qty }))) });
    if (stage === 'confirmed') return;
    await deliverSalesOrder(whScope, wh, so.id);
    const inv = await invoiceSalesOrder(salesScope, sales, so.id);
    if (stage === 'paid') await recordReceipt(finScope, fin, inv.id, { amountCents: Number(inv.total_cents), method: 'bank_transfer', reference: `RCPT-${k}`, idempotencyKey: `seed-rcpt-${k}` });
  };
  await sell('C001', [['LAP-14-I5', 4], ['MON-24', 4]], 'paid', '1');
  await sell('C002', [['CHR-ERG', 3], ['PAP-A4', 10]], 'invoiced', '2');
  await sell('C001', [['MON-24', 2]], 'confirmed', '3');
  return { organization: ids.org, users: USERS.length, vendors: VENDORS.length, items: ITEMS.length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  seed()
    .then((r) => {
      console.log(JSON.stringify(r));
      return pool.end();
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
