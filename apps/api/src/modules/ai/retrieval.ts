/**
 * Grounded retrieval with the SAME authorization as the REST API: a chunk is a candidate only if the
 * user's organization owns it, its branch is within the user's scope, and the user's role holds the
 * permission recorded on its document. Filtering happens in SQL before anything reaches the model,
 * so a prompt can never talk the model into revealing a record the user could not open themselves.
 */
import type { Db } from '../../db/pool.js';
import { permissionsFor } from '../../lib/permissions.js';
import { ai } from '../../lib/providers.js';
import type { Scope } from '../../lib/scope.js';

export interface Source {
  id: string;
  title: string;
  text: string;
  sourceType: string;
  sourceId: string;
  score: number;
}

const cosine = (a: number[], b: number[]) => {
  let dot = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) dot += a[i] * b[i];
  return dot; // vectors are L2-normalised by the AI service
};

export async function retrieve(db: Db, scope: Scope, question: string, limit = 8): Promise<Source[]> {
  const perms = permissionsFor(scope.role);
  const base = `FROM ai_chunks c JOIN ai_documents d ON d.id = c.document_id
     WHERE d.org_id = $1 AND (d.branch_id IS NULL OR $2::uuid IS NULL OR d.branch_id = $2) AND d.permission = ANY($3)`;
  const lexical = await db.query(
    `SELECT c.id, d.title, c.text, d.source_type, d.source_id, ts_rank(c.tsv, q) AS score
       ${base.replace('WHERE', ", to_tsquery('simple', $4) q WHERE")} AND c.tsv @@ q ORDER BY score DESC LIMIT $5`,
    [scope.orgId, scope.branchId, perms, toOrQuery(question), limit * 3],
  );
  let rows = lexical.rows.map((r) => ({ ...r, score: Number(r.score) }));
  if (rows.length < limit) {
    // Semantic fallback over the most recent allowed chunks (hashing embeddings from the AI service).
    try {
      const { embeddings } = await ai<{ embeddings: number[][] }>('/v1/embed', { texts: [question] });
      const pool = await db.query(`SELECT c.id, d.title, c.text, d.source_type, d.source_id, c.embedding ${base} ORDER BY d.indexed_at DESC LIMIT 500`, [scope.orgId, scope.branchId, perms]);
      const seen = new Set(rows.map((r) => r.id));
      const semantic = pool.rows
        .filter((r) => !seen.has(r.id))
        .map((r) => ({ id: r.id, title: r.title, text: r.text, source_type: r.source_type, source_id: r.source_id, score: cosine(embeddings[0], r.embedding) }))
        .filter((r) => r.score > 0.15)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit - rows.length);
      rows = rows.concat(semantic);
    } catch {
      /* lexical results only; the caller still answers or degrades */
    }
  }
  return rows.slice(0, limit).map((r) => ({ id: r.id, title: r.title, text: r.text, sourceType: r.source_type, sourceId: r.source_id, score: Math.round(r.score * 1000) / 1000 }));
}

/** "which vendor supplies laptops?" -> 'which | vendor | supplies | laptops' (safe: only word characters). */
export function toOrQuery(q: string) {
  const words = q.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  const stop = new Set(['the', 'is', 'are', 'what', 'which', 'who', 'how', 'many', 'much', 'of', 'for', 'to', 'in', 'on', 'and', 'or', 'do', 'we', 'our', 'me', 'a', 'an', 'show', 'list', 'tell', 'about', 'with', 'from', 'any']);
  const kept = [...new Set(words.filter((w) => !stop.has(w)))].slice(0, 12);
  return kept.length ? kept.join(' | ') : 'zzznomatch';
}
