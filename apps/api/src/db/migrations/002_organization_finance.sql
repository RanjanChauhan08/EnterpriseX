-- 002: organization structure, scoped access, chart of accounts, fiscal periods and the double-entry ledger.
CREATE TABLE organizations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL UNIQUE,
  base_currency char(3) NOT NULL DEFAULT 'INR',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE branches (
  id     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES organizations(id),
  code   text NOT NULL CHECK (code ~ '^[A-Z0-9]{2,10}$'),
  name   text NOT NULL,
  state_code char(2) NOT NULL,                    -- GST: intra-state (CGST+SGST) vs inter-state (IGST)
  UNIQUE (org_id, code)
);
CREATE TABLE departments (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES branches(id),
  code      text NOT NULL CHECK (code ~ '^[A-Z0-9]{2,10}$'),
  name      text NOT NULL,
  UNIQUE (branch_id, code)
);
CREATE TABLE warehouses (
  id        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  branch_id uuid NOT NULL REFERENCES branches(id),
  code      text NOT NULL UNIQUE CHECK (code ~ '^[A-Z0-9]{2,10}$'),
  name      text NOT NULL
);

-- Where a user may act. A NULL branch means "every branch of the organization" (finance HQ, admins).
ALTER TABLE users
  ADD COLUMN org_id uuid REFERENCES organizations(id),
  ADD COLUMN branch_id uuid REFERENCES branches(id),
  ADD COLUMN department_id uuid REFERENCES departments(id),
  ADD COLUMN approval_limit_cents bigint NOT NULL DEFAULT 0 CHECK (approval_limit_cents >= 0),
  ADD COLUMN modules text[] NOT NULL DEFAULT '{}';  -- extra module grants beyond the role defaults
CREATE TABLE user_warehouses (
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  PRIMARY KEY (user_id, warehouse_id)
);

CREATE TABLE accounts (
  org_id  uuid NOT NULL REFERENCES organizations(id),
  code    text NOT NULL CHECK (code ~ '^[0-9]{4}$'),
  name    text NOT NULL,
  type    text NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'revenue', 'expense')),
  is_control boolean NOT NULL DEFAULT false,      -- AP/AR/inventory: posted only by the system, never by hand
  active  boolean NOT NULL DEFAULT true,
  PRIMARY KEY (org_id, code)
);

CREATE TABLE fiscal_periods (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id   uuid NOT NULL REFERENCES organizations(id),
  period   char(7) NOT NULL CHECK (period ~ '^\d{4}-\d{2}$'),
  status   text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  closed_at timestamptz,
  closed_by uuid REFERENCES users(id),
  UNIQUE (org_id, period)
);

CREATE TABLE journal_entries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id),
  branch_id   uuid REFERENCES branches(id),
  number      text NOT NULL UNIQUE,
  entry_date  date NOT NULL,
  period      char(7) NOT NULL,
  source_type text NOT NULL CHECK (source_type IN ('manual', 'goods_receipt', 'vendor_invoice', 'payment', 'delivery', 'customer_invoice', 'receipt', 'reversal', 'adjustment')),
  source_id   uuid,
  memo        text NOT NULL,
  reversal_of uuid REFERENCES journal_entries(id),
  idempotency_key text NOT NULL UNIQUE,           -- one posting per business event, even if retried
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (org_id, period) REFERENCES fiscal_periods(org_id, period)
);
CREATE UNIQUE INDEX journal_one_reversal ON journal_entries (reversal_of) WHERE reversal_of IS NOT NULL;
CREATE INDEX journal_source_idx ON journal_entries (source_type, source_id);
CREATE INDEX journal_period_idx ON journal_entries (org_id, period);

CREATE TABLE journal_lines (
  id           bigserial PRIMARY KEY,
  entry_id     uuid NOT NULL REFERENCES journal_entries(id),
  org_id       uuid NOT NULL,
  account_code text NOT NULL,
  debit_cents  bigint NOT NULL DEFAULT 0 CHECK (debit_cents >= 0),
  credit_cents bigint NOT NULL DEFAULT 0 CHECK (credit_cents >= 0),
  memo         text,
  CONSTRAINT one_sided CHECK ((debit_cents = 0) <> (credit_cents = 0)),
  FOREIGN KEY (org_id, account_code) REFERENCES accounts(org_id, code)
);
CREATE INDEX journal_lines_entry_idx ON journal_lines (entry_id);
CREATE INDEX journal_lines_account_idx ON journal_lines (org_id, account_code);

-- Every entry must balance and land in an open period. Checked at COMMIT (deferred), so the lines of one
-- entry can be inserted one by one inside the transaction.
CREATE FUNCTION check_journal_balanced() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d bigint; c bigint; n int; st text;
BEGIN
  SELECT coalesce(sum(debit_cents), 0), coalesce(sum(credit_cents), 0), count(*) INTO d, c, n
    FROM journal_lines WHERE entry_id = NEW.id;
  IF n < 2 OR d <> c OR d = 0 THEN
    RAISE EXCEPTION 'journal entry % is not balanced (debits %, credits %, lines %)', NEW.number, d, c, n
      USING ERRCODE = 'check_violation', CONSTRAINT = 'journal_balanced';
  END IF;
  SELECT status INTO st FROM fiscal_periods WHERE org_id = NEW.org_id AND period = NEW.period;
  IF st <> 'open' THEN
    RAISE EXCEPTION 'period % is closed', NEW.period USING ERRCODE = 'check_violation', CONSTRAINT = 'period_open';
  END IF;
  RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER journal_balanced AFTER INSERT ON journal_entries
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();

-- The ledger is append-only: corrections are reversing entries, never edits.
CREATE TRIGGER journal_entries_append_only BEFORE UPDATE OR DELETE ON journal_entries FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER journal_lines_append_only BEFORE UPDATE OR DELETE ON journal_lines FOR EACH ROW EXECUTE FUNCTION reject_change();

-- Operations plumbing
CREATE TABLE outbox_events (
  id            bigserial PRIMARY KEY,
  type          text NOT NULL,
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  dispatched_at timestamptz
);
CREATE INDEX outbox_events_pending_idx ON outbox_events (id) WHERE dispatched_at IS NULL;
CREATE TABLE failed_jobs (
  id        bigserial PRIMARY KEY,
  queue     text NOT NULL,
  job_name  text NOT NULL,
  job_id    text,
  payload   jsonb NOT NULL,
  error     text NOT NULL,
  attempts  integer NOT NULL,
  failed_at timestamptz NOT NULL DEFAULT now(),
  retried_at timestamptz
);
CREATE TABLE notifications (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id),
  channel     text NOT NULL DEFAULT 'email',
  template    text NOT NULL,
  subject     text NOT NULL,
  body        text NOT NULL,
  dedupe_key  text NOT NULL UNIQUE,
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  attempts    integer NOT NULL DEFAULT 0,
  provider_message_id text,
  last_error  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  sent_at     timestamptz
);
