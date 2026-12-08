/**
 * Builds the retrieval index from ERP records. The AI service's data-prep pipeline normalises, chunks
 * and embeds deterministically (same input -> same chunks and hashes), so a re-index only rewrites
 * documents whose content hash changed. Each document records the permission and branch that gate it.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { ai } from '../../lib/providers.js';

interface Rec { sourceType: string; sourceId: string; title: string; permission: string; branchId: string | null; fields: Record<string, unknown> }
interface Prepared { sourceType: string; sourceId: string; title: string; contentHash: string; chunks: { ordinal: number; text: string; embedding: number[] }[] }

async function records(orgId: string): Promise<Rec[]> {
  const q = (sql: string) => pool.query(sql, [orgId]).then((r) => r.rows);
  const out: Rec[] = [];
  for (const v of await q(`SELECT v.*, (SELECT string_agg(DISTINCT i.name, ', ') FROM purchase_orders po JOIN po_lines pl ON pl.po_id = po.id JOIN items i ON i.id = pl.item_id WHERE po.vendor_id = v.id) AS supplies FROM vendors v WHERE org_id = $1`))
    out.push({ sourceType: 'vendor', sourceId: v.id, title: `Vendor ${v.code} ${v.name}`, permission: 'vendors:read', branchId: null, fields: { code: v.code, name: v.name, email: v.email, gstin: v.gstin, paymentTermsDays: v.payment_terms_days, status: v.status, supplies: v.supplies ?? 'none yet' } });
  for (const i of await q(`SELECT i.*, (SELECT sum(qty) FROM stock_levels s WHERE s.item_id = i.id)::float AS on_hand FROM items i WHERE org_id = $1`))
    out.push({ sourceType: 'item', sourceId: i.id, title: `Item ${i.sku} ${i.name}`, permission: 'items:read', branchId: null, fields: { sku: i.sku, name: i.name, uom: i.uom, gstRatePercent: i.tax_rate_bps / 100, salePriceInr: Number(i.sale_price_cents) / 100, reorderLevel: i.reorder_level, onHandAllWarehouses: i.on_hand ?? 0 } });
  for (const p of await q(`SELECT po.*, v.name AS vendor, d.name AS department, w.code AS warehouse FROM purchase_orders po JOIN vendors v ON v.id = po.vendor_id JOIN departments d ON d.id = po.department_id JOIN warehouses w ON w.id = po.warehouse_id WHERE po.org_id = $1`))
    out.push({ sourceType: 'purchase_order', sourceId: p.id, title: `Purchase order ${p.number}`, permission: 'po:read', branchId: p.branch_id, fields: { number: p.number, vendor: p.vendor, department: p.department, warehouse: p.warehouse, status: p.status, totalInr: Number(p.total_cents) / 100, notes: p.notes ?? '', created: String(p.created_at).slice(0, 15) } });
  for (const v of await q(`SELECT vi.*, v.name AS vendor, po.number AS po, po.branch_id FROM vendor_invoices vi JOIN vendors v ON v.id = vi.vendor_id JOIN purchase_orders po ON po.id = vi.po_id WHERE vi.org_id = $1`))
    out.push({ sourceType: 'vendor_invoice', sourceId: v.id, title: `Vendor invoice ${v.invoice_number} from ${v.vendor}`, permission: 'ap:invoice', branchId: v.branch_id, fields: { invoiceNumber: v.invoice_number, vendor: v.vendor, purchaseOrder: v.po, status: v.status, totalInr: Number(v.total_cents) / 100, paidInr: Number(v.paid_cents) / 100, dueDate: String(v.due_date).slice(0, 15) } });
  const policyDir = path.resolve(import.meta.dirname, '../../../../../docs/policies');
  for (const f of ['procurement-policy.md', 'finance-policy.md']) {
    try {
      out.push({ sourceType: 'policy', sourceId: f, title: f.replace('.md', '').replace(/-/g, ' '), permission: 'org:read', branchId: null, fields: { text: readFileSync(path.join(policyDir, f), 'utf8') } });
    } catch {
      /* policy files are optional in slim images */
    }
  }
  return out;
}

export async function reindex(orgId?: string) {
  const orgs = orgId ? [orgId] : (await pool.query('SELECT id FROM organizations')).rows.map((r) => r.id as string);
  let changed = 0;
  let total = 0;
  for (const org of orgs) {
    const recs = await records(org);
    total += recs.length;
    const known = new Map((await pool.query(`SELECT source_type || ':' || source_id AS k, content_hash FROM ai_documents WHERE org_id = $1`, [org])).rows.map((r) => [r.k, r.content_hash]));
    for (let i = 0; i < recs.length; i += 50) {
      const batch = recs.slice(i, i + 50);
      const prep = await ai<{ pipelineVersion: string; documents: Prepared[] }>('/v1/prepare', { records: batch.map(({ sourceType, sourceId, title, fields }) => ({ sourceType, sourceId, title, fields })) });
      for (const [j, d] of prep.documents.entries()) {
        if (known.get(`${d.sourceType}:${d.sourceId}`) === d.contentHash) continue;
        const r = batch[j];
        await withTransaction(async (tx) => {
          const { rows } = await tx.query(
            `INSERT INTO ai_documents (org_id, branch_id, source_type, source_id, permission, title, content_hash, pipeline_version) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (org_id, source_type, source_id) DO UPDATE SET branch_id = $2, permission = $5, title = $6, content_hash = $7, pipeline_version = $8, indexed_at = now() RETURNING id`,
            [org, r.branchId, d.sourceType, d.sourceId, r.permission, d.title, d.contentHash, prep.pipelineVersion],
          );
          await tx.query('DELETE FROM ai_chunks WHERE document_id = $1', [rows[0].id]);
          for (const c of d.chunks) await tx.query('INSERT INTO ai_chunks (document_id, ordinal, text, embedding) VALUES ($1,$2,$3,$4)', [rows[0].id, c.ordinal, c.text, c.embedding]);
        });
        changed++;
      }
    }
  }
  return { documents: total, reindexed: changed };
}
