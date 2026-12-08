import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../db/pool.js';
import { actor } from '../../lib/context.js';
import { sendData } from '../../lib/http.js';
import { can } from '../../lib/permissions.js';
import { idParams } from '../../lib/validation.js';
import { requirePermission } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { assertAiEnabled, assertBudget } from '../ai/routes.js';
import { cancel, decide, getRun, startRun } from './service.js';
import { describeTools, toolByName } from './tools.js';

export const agentRoutes = Router();

agentRoutes.get('/tools', requirePermission('agent:run'), (req, res) => sendData(res, describeTools((t) => can(req.scope!.role, t.permission))));
agentRoutes.post('/runs', requirePermission('agent:run'), validate({ body: z.object({ goal: z.string().trim().min(5).max(500) }) }), async (req, res) => {
  assertAiEnabled();
  await assertBudget(req.scope!.userId);
  sendData(res, await startRun(req.scope!, actor(req), (req.valid.body as { goal: string }).goal), 201);
});
agentRoutes.get('/runs', requirePermission('agent:run'), async (req, res) => {
  const { rows } = await pool.query(`SELECT id, goal, status, cursor, jsonb_array_length(plan->'steps') AS steps, error, created_at, updated_at FROM agent_runs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 30`, [req.scope!.userId]);
  sendData(res, rows);
});
agentRoutes.get('/runs/:id', requirePermission('agent:run'), validate({ params: idParams }), async (req, res) => {
  sendData(res, await getRun(req.scope!, (req.valid.params as { id: string }).id));
});
agentRoutes.post('/runs/:id/decision', requirePermission('agent:run'), validate({ params: idParams, body: z.object({ decision: z.enum(['approve', 'reject']), version: z.number().int().optional() }) }), async (req, res) => {
  const b = req.valid.body as { decision: 'approve' | 'reject'; version?: number };
  sendData(res, await decide(req.scope!, actor(req), (req.valid.params as { id: string }).id, b.decision, b.version));
});
agentRoutes.post('/runs/:id/cancel', requirePermission('agent:run'), validate({ params: idParams }), async (req, res) => {
  sendData(res, await cancel(req.scope!, actor(req), (req.valid.params as { id: string }).id));
});

/**
 * MCP-compatible adapter (JSON-RPC 2.0 over HTTP, methods initialize / tools/list / tools/call) so an
 * external MCP client can use the same tools with the same per-user authorization. Consequential tools
 * are NOT executable here: they need the human-approval flow of /agent/runs.
 */
export const mcpRoutes = Router();
mcpRoutes.post('/', requirePermission('ai:use'), async (req, res) => {
  const { id = null, method, params } = (req.body ?? {}) as { id?: unknown; method?: string; params?: { name?: string; arguments?: unknown } };
  const reply = (result: unknown) => res.json({ jsonrpc: '2.0', id, result });
  const fail = (code: number, message: string) => res.json({ jsonrpc: '2.0', id, error: { code, message } });
  const scope = req.scope!;
  if (method === 'initialize') return reply({ protocolVersion: '2025-06-18', serverInfo: { name: 'enterprisex-erp', version: '1.0.0' }, capabilities: { tools: {} } });
  if (method === 'tools/list') return reply({ tools: describeTools((t) => can(scope.role, t.permission)) });
  if (method === 'tools/call') {
    const tool = toolByName.get(params?.name ?? '');
    if (!tool || !can(scope.role, tool.permission)) return fail(-32601, 'Unknown tool or not permitted.');
    if (tool.consequential) return fail(-32001, 'This tool changes business data and needs human approval: start an agent run instead.');
    const parsed = tool.schema.safeParse(params?.arguments ?? {});
    if (!parsed.success) return fail(-32602, 'Invalid arguments.');
    try {
      const out = await tool.run(scope, actor(req), parsed.data);
      return reply({ content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: { result: out }, isError: false });
    } catch (err) {
      return reply({ content: [{ type: 'text', text: (err as Error).message }], isError: true });
    }
  }
  return fail(-32601, 'Method not found.');
});
