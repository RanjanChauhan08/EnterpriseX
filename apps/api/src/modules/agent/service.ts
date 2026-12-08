/**
 * Bounded agent: plan -> execute with checkpoints -> pause for human approval -> resume.
 * Bounds: at most MAX_STEPS steps, only tools the user's role may call, arguments validated per tool,
 * consequential tools never run without an explicit approval by the user, and every step is persisted
 * (the run's cursor/state is the checkpoint, so a crash resumes from the last finished step).
 */
import { pool } from '../../db/pool.js';
import { withTransaction } from '../../db/tx.js';
import { recordAudit } from '../../lib/audit.js';
import type { Actor } from '../../lib/context.js';
import { AppError, conflict, forbidden, notFound, unprocessable } from '../../lib/errors.js';
import { aiRequests, aiTokens } from '../../lib/metrics.js';
import { can } from '../../lib/permissions.js';
import { ai } from '../../lib/providers.js';
import type { Scope } from '../../lib/scope.js';
import { AGENT_RUN, assertTransition } from '../../lib/state.js';
import { describeTools, toolByName } from './tools.js';

export const MAX_STEPS = 6;
interface PlanStep { tool: string; args: Record<string, unknown>; reason: string }
interface Plan { steps: PlanStep[]; refused: boolean; message?: string; flags: string[]; promptVersion: string; model: string; usage: { inputTokens: number; outputTokens: number; costMicros: number } }

/** "$steps.0.id" -> output of step 0, field id. Only references to EARLIER steps resolve. */
export function resolveArgs(args: unknown, state: Record<string, unknown>, ordinal: number): unknown {
  if (typeof args === 'string' && args.startsWith('$steps.')) {
    const [, idx, ...path] = args.split('.');
    if (Number(idx) >= ordinal) throw unprocessable('BAD_REFERENCE', 'A step can only use results of earlier steps.');
    let v: unknown = state[idx];
    for (const p of path) v = Array.isArray(v) && /^\d+$/.test(p) ? v[Number(p)] : (v as Record<string, unknown> | undefined)?.[p];
    return v;
  }
  if (Array.isArray(args)) return args.map((a) => resolveArgs(a, state, ordinal));
  if (args && typeof args === 'object') return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, resolveArgs(v, state, ordinal)]));
  return args;
}

export async function startRun(scope: Scope, who: Actor, goal: string) {
  const tools = describeTools((t) => can(scope.role, t.permission));
  const plan = await ai<Plan>('/v1/plan', { goal, tools, role: scope.role, maxSteps: MAX_STEPS });
  aiTokens.inc({ direction: 'input' }, plan.usage.inputTokens);
  aiTokens.inc({ direction: 'output' }, plan.usage.outputTokens);
  // Never trust the plan: unknown or not-permitted tools and over-long plans are rejected here.
  const steps = plan.steps.slice(0, MAX_STEPS + 1);
  const status = plan.refused ? 'rejected' : 'planned';
  if (steps.length > MAX_STEPS) throw unprocessable('PLAN_TOO_LONG', `Plans are limited to ${MAX_STEPS} steps.`);
  for (const s of steps) {
    const t = toolByName.get(s.tool);
    if (!t || !can(scope.role, t.permission)) {
      aiRequests.inc({ kind: 'agent', outcome: 'refused' });
      throw forbidden(`The plan uses a tool you are not allowed to use (${s.tool}).`);
    }
  }
  const { rows } = await pool.query(
    `INSERT INTO agent_runs (org_id, user_id, goal, status, plan, prompt_version, error) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [scope.orgId, scope.userId, goal, status, JSON.stringify({ steps, flags: plan.flags, model: plan.model, message: plan.message }), plan.promptVersion, plan.refused ? (plan.message ?? 'refused') : null],
  );
  await pool.query(
    `INSERT INTO ai_interactions (org_id, user_id, kind, conversation_id, question, answer, status, model, prompt_version, input_tokens, output_tokens, cost_micros, flags) VALUES ($1,$2,'agent_plan',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [scope.orgId, scope.userId, rows[0].id, goal, JSON.stringify(steps), plan.refused ? 'refused' : 'ok', plan.model, plan.promptVersion, plan.usage.inputTokens, plan.usage.outputTokens, plan.usage.costMicros, plan.flags],
  );
  await recordAudit(pool, who, { action: 'agent.planned', entityType: 'agent_run', entityId: rows[0].id, after: { goal, steps: steps.map((s) => s.tool), refused: plan.refused } });
  aiRequests.inc({ kind: 'agent', outcome: plan.refused ? 'refused' : 'ok' });
  if (plan.refused) return getRun(scope, rows[0].id);
  return advance(scope, who, rows[0].id);
}

/** Executes steps from the checkpoint until done, a consequential step (pauses) or an error. */
export async function advance(scope: Scope, who: Actor, runId: string, approvedOrdinal?: number) {
  for (let guard = 0; guard <= MAX_STEPS; guard++) {
    const run = await loadRun(scope, runId);
    const steps: PlanStep[] = run.plan.steps;
    if (run.cursor >= steps.length) {
      await pool.query(`UPDATE agent_runs SET status = 'completed', updated_at = now() WHERE id = $1 AND status IN ('planned','executing')`, [runId]);
      break;
    }
    const step = steps[run.cursor];
    const tool = toolByName.get(step.tool)!;
    if (!can(scope.role, tool.permission)) throw forbidden(); // re-checked at execution time (role may have changed)
    if (tool.consequential && approvedOrdinal !== run.cursor) {
      if (run.status !== 'awaiting_approval') {
        assertTransition(AGENT_RUN, 'agent run', run.status, 'awaiting_approval');
        await withTransaction(async (tx) => {
          await tx.query(`UPDATE agent_runs SET status = 'awaiting_approval', version = version + 1, updated_at = now() WHERE id = $1`, [runId]);
          await tx.query(`INSERT INTO agent_steps (run_id, ordinal, tool, args, consequential, status) VALUES ($1,$2,$3,$4,true,'awaiting_approval')`, [runId, run.cursor, step.tool, JSON.stringify(resolveArgs(step.args, run.state, run.cursor))]);
        });
      }
      break;
    }
    if (run.status !== 'executing') assertTransition(AGENT_RUN, 'agent run', run.status, 'executing');
    const started = Date.now();
    let output: unknown;
    try {
      const args = tool.schema.parse(resolveArgs(step.args, run.state, run.cursor));
      output = await tool.run(scope, who, args);
    } catch (err) {
      const message = err instanceof AppError ? err.message : err instanceof Error && 'issues' in err ? 'The step arguments are not valid.' : 'The step failed.';
      await withTransaction(async (tx) => {
        await tx.query(`INSERT INTO agent_steps (run_id, ordinal, tool, args, consequential, status, error, duration_ms, approved_by) VALUES ($1,$2,$3,$4,$5,'error',$6,$7,$8)`, [runId, run.cursor, step.tool, JSON.stringify(step.args), tool.consequential, message, Date.now() - started, approvedOrdinal === run.cursor ? scope.userId : null]);
        await tx.query(`UPDATE agent_runs SET status = 'failed', error = $2, updated_at = now() WHERE id = $1`, [runId, `${step.tool}: ${message}`]);
      });
      await recordAudit(pool, who, { action: 'agent.step_failed', entityType: 'agent_run', entityId: runId, after: { tool: step.tool, message } });
      break;
    }
    // Checkpoint: step result + cursor move commit together.
    await withTransaction(async (tx) => {
      await tx.query(`INSERT INTO agent_steps (run_id, ordinal, tool, args, consequential, status, output, duration_ms, approved_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [runId, run.cursor, step.tool, JSON.stringify(step.args), tool.consequential, tool.consequential ? 'approved' : 'ok', JSON.stringify(output ?? null), Date.now() - started, tool.consequential ? scope.userId : null]);
      await tx.query(`UPDATE agent_runs SET status = 'executing', cursor = cursor + 1, state = state || jsonb_build_object($2::text, $3::jsonb), version = version + 1, updated_at = now() WHERE id = $1`, [runId, String(run.cursor), JSON.stringify(output ?? null)]);
    });
    if (tool.consequential) await recordAudit(pool, who, { action: 'agent.tool_executed', entityType: 'agent_run', entityId: runId, after: { tool: step.tool, output } });
    approvedOrdinal = undefined;
  }
  return getRun(scope, runId);
}

async function loadRun(scope: Scope, id: string) {
  const { rows } = await pool.query(`SELECT * FROM agent_runs WHERE id = $1`, [id]);
  if (!rows[0] || rows[0].user_id !== scope.userId) throw notFound('Agent run');
  return rows[0];
}

export async function getRun(scope: Scope, id: string) {
  const run = await loadRun(scope, id);
  const steps = await pool.query(`SELECT ordinal, tool, args, consequential, status, output, error, duration_ms, created_at FROM agent_steps WHERE run_id = $1 ORDER BY id`, [id]);
  return { ...run, steps: steps.rows };
}

/** Human decision on the paused step. Approval executes it with the user's own (re-checked) authority. */
export async function decide(scope: Scope, who: Actor, id: string, decision: 'approve' | 'reject', expectedVersion?: number) {
  const run = await loadRun(scope, id);
  if (run.status !== 'awaiting_approval') throw conflict('NOT_AWAITING_APPROVAL', 'This run is not waiting for an approval.');
  if (expectedVersion !== undefined && expectedVersion !== run.version) throw conflict('VERSION_MISMATCH', 'The run changed; reload it.');
  if (decision === 'reject') {
    await withTransaction(async (tx) => {
      await tx.query(`UPDATE agent_steps SET status = 'rejected', approved_by = $2 WHERE run_id = $1 AND ordinal = $3 AND status = 'awaiting_approval'`, [id, scope.userId, run.cursor]);
      await tx.query(`UPDATE agent_runs SET status = 'rejected', updated_at = now() WHERE id = $1`, [id]);
    });
    await recordAudit(pool, who, { action: 'agent.rejected', entityType: 'agent_run', entityId: id, after: { step: run.cursor } });
    return getRun(scope, id);
  }
  await pool.query(`DELETE FROM agent_steps WHERE run_id = $1 AND ordinal = $2 AND status = 'awaiting_approval'`, [id, run.cursor]);
  await pool.query(`UPDATE agent_runs SET status = 'executing', updated_at = now() WHERE id = $1`, [id]);
  await recordAudit(pool, who, { action: 'agent.approved', entityType: 'agent_run', entityId: id, after: { step: run.cursor, tool: run.plan.steps[run.cursor].tool } });
  return advance(scope, who, id, run.cursor);
}

export async function cancel(scope: Scope, who: Actor, id: string) {
  const run = await loadRun(scope, id);
  assertTransition(AGENT_RUN, 'agent run', run.status, 'cancelled');
  await pool.query(`UPDATE agent_runs SET status = 'cancelled', updated_at = now() WHERE id = $1`, [id]);
  await recordAudit(pool, who, { action: 'agent.cancelled', entityType: 'agent_run', entityId: id });
  return getRun(scope, id);
}
