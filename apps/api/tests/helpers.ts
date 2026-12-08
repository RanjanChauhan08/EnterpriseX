import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { pool } from '../src/db/pool.js';

export const app = createApp();
export const api = () => request(app);
export const PASSWORD = 'Password123!';

export const ADMIN = 'admin@enterprisex.test';
export const FIN = 'finance@enterprisex.test';
export const PROC = 'procurement@enterprisex.test';
export const PROC_DEL = 'procurement.del@enterprisex.test';
export const MGR_IT = 'manager.it@enterprisex.test';
export const MGR_OPS = 'manager.ops@enterprisex.test';
export const WH = 'warehouse@enterprisex.test';
export const WH_DEL = 'warehouse.del@enterprisex.test';
export const SALES = 'sales@enterprisex.test';

const tokens = new Map<string, string>();

/** Signs in (completing the simulated MFA step for operators) and caches the access token per file. */
export async function tokenFor(email: string, fresh = false): Promise<string> {
  const cached = tokens.get(email);
  if (cached && !fresh) return cached;
  const res = await api().post('/api/v1/auth/login').send({ email, password: PASSWORD });
  if (res.status !== 200) throw new Error(`login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  let data = res.body.data;
  if (data.mfaRequired) {
    const verify = await api().post('/api/v1/auth/mfa/verify').send({ challengeId: data.challengeId, code: data.devCode });
    if (verify.status !== 200) throw new Error(`mfa failed for ${email}: ${JSON.stringify(verify.body)}`);
    data = verify.body.data;
  }
  tokens.set(email, data.accessToken);
  return data.accessToken;
}

export const bearer = async (email: string) => ({ Authorization: `Bearer ${await tokenFor(email)}` });
export const key = () => `test-${randomUUID()}`;
export async function userId(email: string) {
  return (await pool.query<{ id: string }>('SELECT id FROM users WHERE email = $1', [email])).rows[0]!.id;
}

export async function reauth(email: string) {
  const res = await api().post('/api/v1/auth/reauth').set(await bearer(email)).send({ password: PASSWORD });
  if (res.status !== 200) throw new Error(`reauth failed: ${JSON.stringify(res.body)}`);
}

export const as = async (email: string) => ({ ...(await bearer(email)) });
export const one = async (sql: string, p: unknown[] = []) => (await pool.query(sql, p)).rows[0];
export async function ids() {
  const r = await pool.query(`SELECT (SELECT id FROM vendors WHERE code='V001') v1, (SELECT id FROM vendors WHERE code='V003') v3,
    (SELECT id FROM warehouses WHERE code='WBLR1') wblr, (SELECT id FROM warehouses WHERE code='WDEL1') wdel,
    (SELECT d.id FROM departments d JOIN branches b ON b.id=d.branch_id WHERE b.code='BLR' AND d.code='IT') itd,
    (SELECT d.id FROM departments d JOIN branches b ON b.id=d.branch_id WHERE b.code='DEL' AND d.code='OPS') delops,
    (SELECT id FROM items WHERE sku='MON-24') mon, (SELECT id FROM items WHERE sku='LAP-14-I5') lap, (SELECT id FROM customers WHERE code='C001') c1`);
  return r.rows[0] as Record<string, string>;
}

/** Creates, submits and fully approves a PO as the seeded users. Returns the PO detail. */
export async function approvedPo(qty = 2, price = 11_000_00, item = 'mon') {
  const d = await ids();
  const created = await api().post('/api/v1/procurement/purchase-orders').set(await as(PROC)).send({ vendorId: d.v1, warehouseId: d.wblr, departmentId: d.itd, lines: [{ itemId: d[item]!, qty, unitPriceCents: price }] });
  if (created.status !== 201) throw new Error(JSON.stringify(created.body));
  const id = created.body.data.id as string;
  await api().post(`/api/v1/procurement/purchase-orders/${id}/submit`).set(await as(PROC)).expect(200);
  for (const who of [MGR_IT, FIN]) {
    const inbox = await api().get('/api/v1/procurement/approvals').set(await as(who));
    const a = (inbox.body.data as { id: string; entity_id: string }[]).find((x) => x.entity_id === id);
    if (a) await api().post(`/api/v1/procurement/approvals/${a.id}/decision`).set(await as(who)).send({ decision: 'approved' }).expect(200);
  }
  const po = await api().get(`/api/v1/procurement/purchase-orders/${id}`).set(await as(PROC));
  return po.body.data as { id: string; status: string; lines: { id: string; qty: string; unit_price_cents: string }[]; total_cents: string };
}
