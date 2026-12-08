import { randomUUID } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { pool } from '../../db/pool.js';
import { recordAudit } from '../../lib/audit.js';
import { actor } from '../../lib/context.js';
import { AppError, notFound } from '../../lib/errors.js';
import { sendData } from '../../lib/http.js';
import { logger } from '../../lib/logger.js';
import { aiLatency, aiRequests, aiTokens } from '../../lib/metrics.js';
import { ai } from '../../lib/providers.js';
import type { Scope } from '../../lib/scope.js';
import { idParams, uuid } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { reindex } from './indexer.js';
import { retrieve, type Source } from './retrieval.js';

export const aiRoutes = Router();

interface Answer {
  answer: string;
  citations: string[];
  facts: { text: string; sourceId: string }[];
  suggestions: string[];
  refused: boolean;
  flags: string[];
  usage: { inputTokens: number; outputTokens: number; costMicros: number };
  model: string;
  provider: string;
  promptVersion: string;
}

/** Per-user budget: requests per hour and tokens per day (cost control, abuse control). */
export async function assertBudget(userId: string) {
  const { rows } = await pool.query(
    `SELECT count(*) FILTER (WHERE created_at > now() - interval '1 hour')::int AS hour,
            coalesce(sum(input_tokens + output_tokens) FILTER (WHERE created_at > now() - interval '1 day'), 0)::int AS tokens
       FROM ai_interactions WHERE user_id = $1 AND created_at > now() - interval '1 day'`,
    [userId],
  );
  if (rows[0].hour >= env.AI_RATE_PER_HOUR || rows[0].tokens >= env.AI_TOKENS_PER_DAY) {
    aiRequests.inc({ kind: 'assistant', outcome: 'rate_limited' });
    throw new AppError(429, 'AI_BUDGET_EXCEEDED', 'You have reached your AI assistant limit for now. The rest of the ERP is unaffected.', { retryAfterSeconds: 3600 });
  }
}

export function assertAiEnabled() {
  if (!env.AI_ENABLED) throw new AppError(503, 'AI_DISABLED', 'The AI assistant is switched off. Every ERP function still works without it.');
}

const askSchema = z.object({ question: z.string().trim().min(3).max(1000), conversationId: uuid.optional() });

async function answerQuestion(scope: Scope, q: z.infer<typeof askSchema>) {
  const conversationId = q.conversationId ?? randomUUID();
  if (q.conversationId) {
    const own = await pool.query(`SELECT 1 FROM ai_interactions WHERE conversation_id = $1 AND user_id <> $2 LIMIT 1`, [q.conversationId, scope.userId]);
    if (own.rows[0]) throw notFound('Conversation');
  }
  const history = q.conversationId
    ? (await pool.query(`SELECT question, answer FROM ai_interactions WHERE conversation_id = $1 AND user_id = $2 AND status = 'ok' ORDER BY created_at DESC LIMIT 4`, [conversationId, scope.userId])).rows.reverse()
    : [];
  const sources = await retrieve(pool, scope, q.question);
  return { conversationId, sources, history };
}

async function log(scope: Scope, conversationId: string, question: string, sources: Source[], started: number, a: Partial<Answer> & { status: string }) {
  const { rows } = await pool.query(
    `INSERT INTO ai_interactions (org_id, user_id, kind, conversation_id, question, answer, citations, facts, suggestions, status, provider, model, prompt_version, input_tokens, output_tokens, cost_micros, latency_ms, retrieved, flags)
     VALUES ($1,$2,'assistant',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING id`,
    [scope.orgId, scope.userId, conversationId, question, a.answer ?? null, JSON.stringify(a.citations ?? []), JSON.stringify(a.facts ?? []), JSON.stringify(a.suggestions ?? []), a.status, a.provider ?? null, a.model ?? null, a.promptVersion ?? null, a.usage?.inputTokens ?? 0, a.usage?.outputTokens ?? 0, a.usage?.costMicros ?? 0, Date.now() - started, sources.length, a.flags ?? []],
  );
  aiRequests.inc({ kind: 'assistant', outcome: a.status });
  aiLatency.observe({ kind: 'assistant' }, (Date.now() - started) / 1000);
  if (a.usage) {
    aiTokens.inc({ direction: 'input' }, a.usage.inputTokens);
    aiTokens.inc({ direction: 'output' }, a.usage.outputTokens);
  }
  return rows[0].id as string;
}

/**
 * Asks the model with the retrieved sources only. The answer is post-checked: every citation must be one
 * of the sources we sent, otherwise it is dropped (and flagged). Verified facts are quoted from records;
 * suggestions are labelled as generated and never executed.
 */
async function generate(scope: Scope, question: string, sources: Source[], history: unknown[]) {
  const a = await ai<Answer>('/v1/answer', { question, history, role: scope.role, sources: sources.map(({ id, title, text, sourceType }) => ({ id, title, text, sourceType })) });
  const allowed = new Set(sources.map((s) => s.id));
  const bad = a.citations.filter((c) => !allowed.has(c));
  if (bad.length) a.flags = [...a.flags, 'invalid_citation_removed'];
  a.citations = a.citations.filter((c) => allowed.has(c));
  a.facts = a.facts.filter((f) => allowed.has(f.sourceId));
  return a;
}

const publicSources = (s: Source[]) => s.map(({ id, title, sourceType, sourceId, score, text }) => ({ id, title, sourceType, sourceId, score, excerpt: text.slice(0, 240) }));

/** JSON or Server-Sent Events (Accept: text/event-stream). The client cancels by closing the stream. */
aiRoutes.post('/ask', requirePermission('ai:use'), validate({ body: askSchema }), async (req: Request, res: Response) => {
  assertAiEnabled();
  const scope = req.scope!;
  await assertBudget(scope.userId);
  const body = req.valid.body as z.infer<typeof askSchema>;
  const started = Date.now();
  const { conversationId, sources, history } = await answerQuestion(scope, body);
  const stream = (req.header('accept') ?? '').includes('text/event-stream');
  let closed = false;
  req.on('close', () => (closed = !res.writableFinished));
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  if (stream) {
    res.status(200).set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    send('meta', { conversationId, sources: publicSources(sources) });
  }
  let a: Answer;
  try {
    a = await generate(scope, body.question, sources, history);
  } catch (err) {
    // Graceful degradation: no generated text, but the user still gets the matching records (verified).
    logger.warn({ err: (err as Error).message }, 'AI service unavailable; degrading');
    const id = await log(scope, conversationId, body.question, sources, started, { status: 'degraded' });
    const degraded = { interactionId: id, conversationId, degraded: true, message: 'The AI assistant is unavailable right now. These records match your question.', sources: publicSources(sources) };
    if (stream) {
      send('degraded', degraded);
      return void res.end();
    }
    return sendData(res, degraded);
  }
  if (closed) {
    await log(scope, conversationId, body.question, sources, started, { ...a, status: 'cancelled' });
    return;
  }
  const id = await log(scope, conversationId, body.question, sources, started, { ...a, status: a.refused ? 'refused' : 'ok' });
  const result = { interactionId: id, conversationId, answer: a.answer, refused: a.refused, citations: a.citations, facts: a.facts, suggestions: a.suggestions, flags: a.flags, sources: publicSources(sources), model: a.model, promptVersion: a.promptVersion, usage: a.usage };
  if (!stream) return sendData(res, result);
  // Stream the answer in small pieces; stop as soon as the client cancels.
  const words = a.answer.split(/(\s+)/);
  for (let i = 0; i < words.length && !closed; i += 6) {
    send('token', { text: words.slice(i, i + 6).join('') });
    await new Promise((r) => setTimeout(r, 15));
  }
  if (closed) {
    await pool.query(`UPDATE ai_interactions SET status = 'cancelled' WHERE id = $1`, [id]);
    return;
  }
  send('done', result);
  res.end();
});

aiRoutes.get('/conversations', requirePermission('ai:use'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (conversation_id) conversation_id, question AS title, created_at FROM ai_interactions WHERE user_id = $1 AND kind = 'assistant'
      ORDER BY conversation_id, created_at`,
    [req.scope!.userId],
  );
  sendData(res, rows.sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at)).slice(0, 30));
});
aiRoutes.get('/conversations/:id', requirePermission('ai:use'), validate({ params: idParams }), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT i.id, i.question, i.answer, i.citations, i.facts, i.suggestions, i.status, i.flags, i.created_at, f.rating, f.correction
       FROM ai_interactions i LEFT JOIN ai_feedback f ON f.interaction_id = i.id AND f.user_id = i.user_id
      WHERE i.conversation_id = $1 AND i.user_id = $2 ORDER BY i.created_at`,
    [(req.valid.params as { id: string }).id, req.scope!.userId],
  );
  if (!rows.length) throw notFound('Conversation');
  sendData(res, rows);
});
aiRoutes.post('/interactions/:id/feedback', requirePermission('ai:use'), validate({ params: idParams, body: z.object({ rating: z.enum(['up', 'down']), correction: z.string().trim().max(1000).optional() }) }), async (req, res) => {
  const { id } = req.valid.params as { id: string };
  const b = req.valid.body as { rating: string; correction?: string };
  const own = await pool.query(`SELECT 1 FROM ai_interactions WHERE id = $1 AND user_id = $2`, [id, req.scope!.userId]);
  if (!own.rows[0]) throw notFound('Interaction');
  await pool.query(
    `INSERT INTO ai_feedback (interaction_id, user_id, rating, correction) VALUES ($1,$2,$3,$4) ON CONFLICT (interaction_id, user_id) DO UPDATE SET rating = $3, correction = $4, created_at = now()`,
    [id, req.scope!.userId, b.rating, b.correction ?? null],
  );
  sendData(res, { saved: true });
});

aiRoutes.post('/reindex', requirePermission('ai:admin'), async (req, res) => {
  const out = await reindex(req.scope!.orgId);
  await recordAudit(pool, actor(req), { action: 'ai.reindexed', entityType: 'ai_index', after: out });
  sendData(res, out);
});
/** Operational view for admins: latency, errors, tokens/cost, retrieval and tool outcomes (last 24h). */
aiRoutes.get('/metrics', requirePermission('ai:admin'), async (req, res) => {
  const { rows } = await pool.query(
    `SELECT count(*)::int AS requests, count(*) FILTER (WHERE status = 'ok')::int AS ok, count(*) FILTER (WHERE status = 'degraded')::int AS degraded,
            count(*) FILTER (WHERE status = 'refused')::int AS refused, count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
            percentile_disc(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50_ms, percentile_disc(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95_ms,
            coalesce(sum(input_tokens), 0)::int AS input_tokens, coalesce(sum(output_tokens), 0)::int AS output_tokens, coalesce(sum(cost_micros), 0)::bigint AS cost_micros,
            round(avg(retrieved), 2) AS avg_retrieved, count(*) FILTER (WHERE retrieved = 0)::int AS zero_retrieval,
            count(*) FILTER (WHERE 'prompt_injection_suspected' = ANY(flags))::int AS injection_flags
       FROM ai_interactions WHERE org_id = $1 AND created_at > now() - interval '1 day'`,
    [req.scope!.orgId],
  );
  const tools = await pool.query(
    `SELECT s.tool, s.status, count(*)::int AS n FROM agent_steps s JOIN agent_runs r ON r.id = s.run_id WHERE r.org_id = $1 AND s.created_at > now() - interval '1 day' GROUP BY 1, 2 ORDER BY 1, 2`,
    [req.scope!.orgId],
  );
  const feedback = await pool.query(`SELECT rating, count(*)::int AS n FROM ai_feedback f JOIN ai_interactions i ON i.id = f.interaction_id WHERE i.org_id = $1 GROUP BY 1`, [req.scope!.orgId]);
  sendData(res, { assistant: rows[0], tools: tools.rows, feedback: feedback.rows, aiEnabled: env.AI_ENABLED });
});
