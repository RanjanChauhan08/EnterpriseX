# EnterpriseX: integrated Finance, Procurement, Inventory & Sales ERP

Functional localhost build of Project 08. Roles: procurement officer, warehouse operator, sales user, finance officer, department manager, ERP administrator.

## Run
Docker Desktop running, then double-click `start.cmd` (or `docker compose up -d --build`).
Web http://localhost:3300 · API http://localhost:4300 · vendor sandbox http://localhost:8330.
All seeded accounts use `Password123!`: `finance@`, `procurement@`, `manager.it@`, `warehouse@`, `sales@`, `admin@` + `enterprisex.test`.
Finance officer and admin require an MFA code (echoed by the API in dev: `MFA_DEV_ECHO`).

## Architecture
```
Next.js web (BFF, httpOnly cookies) -> Express API (Postgres, Redis/BullMQ worker)
                                        |-> finance service (FastAPI: tax, trial balance, P&L, aging)
                                        |-> ai service (FastAPI: guard, embeddings, model-agnostic LLM)
                                        '-> sandbox (vendor portal + signed webhooks + storage, fault injection)
```
- Append-only double-entry ledger (deferred trigger rejects unbalanced entries or closed periods); reversals are mirror entries.
- Stock ledger is append-only with moving-average valuation and row locks.
- PO approvals: department manager, plus finance officer at or above ₹5,00,000; approval limits; no self-approval.
- Goods receipt posts stock + GRNI in one transaction. Vendor invoice does a three-way match; duplicates blocked by `UNIQUE(vendor_id, invoice_number)`. Payments need re-auth and an Idempotency-Key.
- Sales: order -> delivery (cost of sales) -> invoice -> receipt.
- **Capstone, purchase-to-pay saga** (`modules/workflows/p2p.ts`): receive -> invoice/match -> pay; each stage is checkpointed and on failure compensated in reverse (void invoice, reverse receipt); `recoverWorkflows` resumes interrupted runs. Faults are injected with `X-Inject-Fault` when `FAULT_INJECTION=true`.
- Integrity report (`/finance/integrity`): ledger balanced, stock ledger = levels, inventory GL = stock value, GRNI = uninvoiced receipts, AP/AR GL = open invoices, no duplicate postings.

## AI extension (A01-A15 in brief)
Assistant UI with SSE streaming/cancel/feedback (A01-02) · retrieval filtered in SQL by org/branch/permission, so AI sees only what the REST API would show (A03) · threat model below (A04) · deterministic data-prep pipeline `services/ai/app/prepare.py` (A05) · separate FastAPI service (A06) · bounded agent, max 6 steps, role-filtered tools, human approval for `draft/submit_purchase_order` (A07) · MCP-style JSON-RPC at `/api/v1/mcp`, consequential tools refused (A08) · Docker Compose (A09) · Git history + tags (A10) · evals `services/ai/evals` (A12) · this README (A13) · deploy = same compose (A14) · incidents below (A15). Model is swappable via `AI_PROVIDER` (`mock` default, or `openai_compatible`).

Threat model: prompt injection (regex guard, retrieved text treated as data, answers validated against sources) · data leakage (SQL-level RBAC on retrieval) · excessive agency (approval gate, bounded steps) · cost abuse (hourly/daily budgets) · AI outage (degrades to record matches).

## Tests
`apps/api`: `PYTHON=python npm test` (12 integration tests incl. capstone compensation) · `services/finance` and `services/ai`: `pytest` · `apps/web`: `npm test`. Python eval: `python services/ai/evals/run_evals.py`.

## Incidents / runbook
Duplicate vendor invoice -> blocked, see audit. Failed P2P run -> `workflow_runs`; compensation is automatic, `recoverWorkflows` resumes crashes. Integrity check red -> inspect the named check, post a reversing journal. AI down -> assistant shows matching records; ERP unaffected. Sandbox faults: `vendor_down`, `vendor_rejects`, `webhooks_drop`, `storage_down`.

## Known limitations
Trimmed for a 30-minute build: no Playwright E2E, no CI/cloud deploy, brief docs, minimal UI polish, mock LLM by default.
