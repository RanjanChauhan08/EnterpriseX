/**
 * Resource-level authorization. Every user belongs to one organization; a branch-scoped user only sees
 * and changes records of their branch (branchId NULL = every branch: finance HQ, admins). Warehouse
 * operators act only in warehouses assigned to them. Approvers are limited by their approval limit.
 * The SAME checks guard the REST API, AI retrieval and agent tools (docs/ai/threat-model.md).
 */
import type { RequestHandler } from 'express';
import { pool, type Db } from '../db/pool.js';
import { forbidden, notFound } from './errors.js';
import type { Role } from './permissions.js';

export interface Scope {
  userId: string;
  role: Role;
  orgId: string;
  branchId: string | null;
  departmentId: string | null;
  approvalLimitCents: number;
  warehouseIds: string[];
}

export async function loadScope(db: Db, userId: string): Promise<Scope> {
  const { rows } = await db.query(
    `SELECT u.id, u.role, u.org_id, u.branch_id, u.department_id, u.approval_limit_cents,
            coalesce(array_agg(uw.warehouse_id) FILTER (WHERE uw.warehouse_id IS NOT NULL), '{}') AS warehouse_ids
       FROM users u LEFT JOIN user_warehouses uw ON uw.user_id = u.id WHERE u.id = $1 GROUP BY u.id`,
    [userId],
  );
  const r = rows[0];
  if (!r?.org_id) throw forbidden('Your account is not assigned to an organization.');
  return {
    userId: r.id,
    role: r.role,
    orgId: r.org_id,
    branchId: r.branch_id,
    departmentId: r.department_id,
    approvalLimitCents: Number(r.approval_limit_cents),
    warehouseIds: r.warehouse_ids,
  };
}

/** Express middleware: req.scope for every authenticated ERP route. */
export const withScope: RequestHandler = async (req, _res, next) => {
  try {
    req.scope = await loadScope(pool, req.auth!.userId);
    next();
  } catch (err) {
    next(err);
  }
};

/** Records outside the user's scope are reported as "not found", so ids of other branches don't leak. */
export function assertBranch(scope: Scope, record: { org_id: string; branch_id?: string | null } | undefined, what: string) {
  if (!record || record.org_id !== scope.orgId) throw notFound(what);
  if (scope.branchId && record.branch_id && record.branch_id !== scope.branchId) throw notFound(what);
}

export async function assertWarehouse(db: Db, scope: Scope, warehouseId: string) {
  const { rows } = await db.query(
    `SELECT w.id, b.org_id, w.branch_id FROM warehouses w JOIN branches b ON b.id = w.branch_id WHERE w.id = $1`,
    [warehouseId],
  );
  assertBranch(scope, rows[0], 'Warehouse');
  if (scope.role === 'warehouse_operator' && !scope.warehouseIds.includes(warehouseId))
    throw forbidden('You are not assigned to this warehouse.');
}

/** SQL fragment + params for list queries: `alias.org_id = $a AND ($b::uuid IS NULL OR alias.branch_id = $b)`. */
export function scopeSql(scope: Scope, alias: string, start: number) {
  return {
    sql: `${alias}.org_id = $${start} AND ($${start + 1}::uuid IS NULL OR ${alias}.branch_id = $${start + 1})`,
    params: [scope.orgId, scope.branchId] as unknown[],
  };
}
