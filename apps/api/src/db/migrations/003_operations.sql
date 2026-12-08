-- 003: vendors, customers, items, stock ledger, purchasing, approvals, goods receipt, vendor invoices,
-- sales, customer invoices and payments.
CREATE TABLE vendors (
  id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id  uuid NOT NULL REFERENCES organizations(id),
  code    text NOT NULL CHECK (code ~ '^V[0-9]{3,6}$'),
  name    text NOT NULL,
  email   citext NOT NULL,
  gstin   text NOT NULL CHECK (gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][0-9A-Z]Z[0-9A-Z]$'),
  payment_terms_days int NOT NULL DEFAULT 30 CHECK (payment_terms_days BETWEEN 0 AND 180),
  status  text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'blocked')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);
CREATE TABLE customers (
  id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id  uuid NOT NULL REFERENCES organizations(id),
  code    text NOT NULL CHECK (code ~ '^C[0-9]{3,6}$'),
  name    text NOT NULL,
  email   citext NOT NULL,
  state_code char(2) NOT NULL,
  credit_limit_cents bigint NOT NULL DEFAULT 0 CHECK (credit_limit_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, code)
);
CREATE TABLE items (
  id      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id  uuid NOT NULL REFERENCES organizations(id),
  sku     text NOT NULL CHECK (sku ~ '^[A-Z0-9-]{3,30}$'),
  name    text NOT NULL,
  uom     text NOT NULL DEFAULT 'EA',
  tax_rate_bps int NOT NULL DEFAULT 1800 CHECK (tax_rate_bps IN (0, 500, 1200, 1800, 2800)),
  sale_price_cents bigint NOT NULL CHECK (sale_price_cents > 0),
  reorder_level int NOT NULL DEFAULT 0 CHECK (reorder_level >= 0),
  UNIQUE (org_id, sku)
);

-- Moving-average valuation: value_cents / qty is the current unit cost.
CREATE TABLE stock_levels (
  item_id      uuid NOT NULL REFERENCES items(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  qty          numeric(14,3) NOT NULL DEFAULT 0,
  value_cents  bigint NOT NULL DEFAULT 0,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (item_id, warehouse_id),
  CONSTRAINT stock_not_negative CHECK (qty >= 0 AND value_cents >= 0),
  CONSTRAINT stock_value_zero_when_empty CHECK (qty > 0 OR value_cents = 0)
);
CREATE TABLE stock_ledger (
  id           bigserial PRIMARY KEY,
  item_id      uuid NOT NULL REFERENCES items(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  movement     text NOT NULL CHECK (movement IN ('receipt', 'issue', 'adjustment', 'receipt_reversal', 'issue_reversal')),
  qty          numeric(14,3) NOT NULL CHECK (qty <> 0),
  value_cents  bigint NOT NULL,
  source_type  text NOT NULL,
  source_id    uuid NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  created_by   uuid REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_ledger_item_idx ON stock_ledger (item_id, warehouse_id, id);
CREATE TRIGGER stock_ledger_append_only BEFORE UPDATE OR DELETE ON stock_ledger FOR EACH ROW EXECUTE FUNCTION reject_change();

CREATE TABLE purchase_orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id),
  branch_id     uuid NOT NULL REFERENCES branches(id),
  department_id uuid NOT NULL REFERENCES departments(id),
  vendor_id     uuid NOT NULL REFERENCES vendors(id),
  warehouse_id  uuid NOT NULL REFERENCES warehouses(id),
  number        text NOT NULL UNIQUE,
  status        text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'rejected', 'partially_received', 'received', 'closed', 'cancelled')),
  subtotal_cents bigint NOT NULL DEFAULT 0 CHECK (subtotal_cents >= 0),
  tax_cents     bigint NOT NULL DEFAULT 0 CHECK (tax_cents >= 0),
  total_cents   bigint NOT NULL DEFAULT 0 CHECK (total_cents = subtotal_cents + tax_cents),
  notes         text,
  vendor_ack    text CHECK (vendor_ack IN ('pending', 'acknowledged', 'failed')),
  vendor_ref    text,
  version       int NOT NULL DEFAULT 1,
  created_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX purchase_orders_list_idx ON purchase_orders (org_id, branch_id, status, created_at DESC);
CREATE TABLE po_lines (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id        uuid NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  line_no      int NOT NULL,
  item_id      uuid NOT NULL REFERENCES items(id),
  qty          numeric(14,3) NOT NULL CHECK (qty > 0),
  unit_price_cents bigint NOT NULL CHECK (unit_price_cents > 0),
  tax_rate_bps int NOT NULL,
  received_qty numeric(14,3) NOT NULL DEFAULT 0,
  invoiced_qty numeric(14,3) NOT NULL DEFAULT 0,
  UNIQUE (po_id, line_no),
  CONSTRAINT received_within_ordered CHECK (received_qty BETWEEN 0 AND qty),
  CONSTRAINT invoiced_within_received CHECK (invoiced_qty BETWEEN 0 AND received_qty)
);

-- Approval chain: one row per required step. A step is decided once (decided_at set) by someone whose
-- approval limit covers the amount and who is not the requester.
CREATE TABLE approvals (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  entity_type   text NOT NULL CHECK (entity_type IN ('purchase_order', 'vendor_invoice', 'journal')),
  entity_id     uuid NOT NULL,
  step          int NOT NULL,
  approver_role text NOT NULL,
  amount_cents  bigint NOT NULL,
  decision      text CHECK (decision IN ('approved', 'rejected')),
  decided_by    uuid REFERENCES users(id),
  comment       text,
  decided_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (entity_type, entity_id, step),
  CONSTRAINT decided_consistently CHECK ((decision IS NULL) = (decided_at IS NULL) AND (decision IS NULL) = (decided_by IS NULL))
);
CREATE INDEX approvals_pending_idx ON approvals (approver_role, created_at) WHERE decision IS NULL;

CREATE TABLE goods_receipts (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  po_id        uuid NOT NULL REFERENCES purchase_orders(id),
  number       text NOT NULL UNIQUE,
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  status       text NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  total_cents  bigint NOT NULL CHECK (total_cents > 0),
  idempotency_key text NOT NULL UNIQUE,
  delivery_note text,
  received_by  uuid NOT NULL REFERENCES users(id),
  received_at  timestamptz NOT NULL DEFAULT now(),
  reversed_at  timestamptz,
  reversal_reason text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE gr_lines (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gr_id      uuid NOT NULL REFERENCES goods_receipts(id),
  po_line_id uuid NOT NULL REFERENCES po_lines(id),
  qty        numeric(14,3) NOT NULL CHECK (qty > 0),
  unit_cost_cents bigint NOT NULL CHECK (unit_cost_cents > 0)
);

CREATE TABLE vendor_invoices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id),
  vendor_id     uuid NOT NULL REFERENCES vendors(id),
  po_id         uuid NOT NULL REFERENCES purchase_orders(id),
  invoice_number text NOT NULL CHECK (length(invoice_number) BETWEEN 1 AND 40),
  invoice_date  date NOT NULL,
  due_date      date NOT NULL,
  subtotal_cents bigint NOT NULL CHECK (subtotal_cents > 0),
  tax_cents     bigint NOT NULL CHECK (tax_cents >= 0),
  total_cents   bigint NOT NULL CHECK (total_cents = subtotal_cents + tax_cents),
  paid_cents    bigint NOT NULL DEFAULT 0,
  status        text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'exception', 'posted', 'partially_paid', 'paid', 'cancelled')),
  match_result  jsonb,
  document_key  text,
  created_by    uuid NOT NULL REFERENCES users(id),
  created_at    timestamptz NOT NULL DEFAULT now(),
  posted_at     timestamptz,
  -- A vendor's invoice number can only ever be booked once (duplicate invoice posting, INC-2).
  CONSTRAINT vendor_invoice_unique UNIQUE (vendor_id, invoice_number),
  CONSTRAINT paid_within_total CHECK (paid_cents BETWEEN 0 AND total_cents)
);
CREATE INDEX vendor_invoices_open_idx ON vendor_invoices (org_id, due_date) WHERE status IN ('posted', 'partially_paid');
CREATE TABLE vendor_invoice_lines (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id uuid NOT NULL REFERENCES vendor_invoices(id) ON DELETE CASCADE,
  po_line_id uuid NOT NULL REFERENCES po_lines(id),
  qty        numeric(14,3) NOT NULL CHECK (qty > 0),
  unit_price_cents bigint NOT NULL CHECK (unit_price_cents > 0)
);

CREATE TABLE sales_orders (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id),
  branch_id    uuid NOT NULL REFERENCES branches(id),
  customer_id  uuid NOT NULL REFERENCES customers(id),
  warehouse_id uuid NOT NULL REFERENCES warehouses(id),
  number       text NOT NULL UNIQUE,
  status       text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('confirmed', 'delivered', 'invoiced', 'paid', 'cancelled')),
  subtotal_cents bigint NOT NULL CHECK (subtotal_cents >= 0),
  tax_cents    bigint NOT NULL CHECK (tax_cents >= 0),
  total_cents  bigint NOT NULL CHECK (total_cents = subtotal_cents + tax_cents),
  cogs_cents   bigint,
  idempotency_key text NOT NULL UNIQUE,
  created_by   uuid NOT NULL REFERENCES users(id),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sales_orders_list_idx ON sales_orders (org_id, branch_id, status, created_at DESC);
CREATE TABLE so_lines (
  id       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  so_id    uuid NOT NULL REFERENCES sales_orders(id) ON DELETE CASCADE,
  item_id  uuid NOT NULL REFERENCES items(id),
  qty      numeric(14,3) NOT NULL CHECK (qty > 0),
  unit_price_cents bigint NOT NULL CHECK (unit_price_cents > 0),
  tax_rate_bps int NOT NULL
);
CREATE TABLE customer_invoices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id),
  so_id       uuid NOT NULL UNIQUE REFERENCES sales_orders(id),   -- one invoice per sales order
  customer_id uuid NOT NULL REFERENCES customers(id),
  number      text NOT NULL UNIQUE,
  invoice_date date NOT NULL,
  due_date    date NOT NULL,
  subtotal_cents bigint NOT NULL,
  tax_cents   bigint NOT NULL,
  total_cents bigint NOT NULL CHECK (total_cents = subtotal_cents + tax_cents),
  paid_cents  bigint NOT NULL DEFAULT 0,
  status      text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'partially_paid', 'paid')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT received_within_total CHECK (paid_cents BETWEEN 0 AND total_cents)
);

CREATE TABLE payments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id),
  direction   text NOT NULL CHECK (direction IN ('outgoing', 'incoming')),
  vendor_invoice_id   uuid REFERENCES vendor_invoices(id),
  customer_invoice_id uuid REFERENCES customer_invoices(id),
  amount_cents bigint NOT NULL CHECK (amount_cents > 0),
  payment_date date NOT NULL,
  method      text NOT NULL CHECK (method IN ('bank_transfer', 'cheque', 'upi')),
  reference   text NOT NULL,
  idempotency_key text NOT NULL UNIQUE,
  reconciled_at timestamptz,
  created_by  uuid NOT NULL REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT payment_target CHECK ((direction = 'outgoing') = (vendor_invoice_id IS NOT NULL) AND (direction = 'incoming') = (customer_invoice_id IS NOT NULL))
);

-- Cross-module workflow runs (purchase-to-pay): which stages completed, what was compensated.
CREATE TABLE workflow_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind        text NOT NULL CHECK (kind IN ('purchase_to_pay', 'order_to_cash')),
  po_id       uuid REFERENCES purchase_orders(id),
  so_id       uuid REFERENCES sales_orders(id),
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'completed', 'failed', 'compensated')),
  steps       jsonb NOT NULL DEFAULT '[]',
  error       text,
  started_by  uuid NOT NULL REFERENCES users(id),
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

-- Webhooks from the vendor portal, de-duplicated by event id.
CREATE TABLE webhook_events (
  id         bigserial PRIMARY KEY,
  provider   text NOT NULL,
  event_id   text NOT NULL,
  event_type text NOT NULL,
  payload    jsonb NOT NULL,
  outcome    text NOT NULL DEFAULT 'received' CHECK (outcome IN ('received', 'applied', 'ignored', 'failed')),
  error      text,
  deliveries int NOT NULL DEFAULT 1,
  received_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, event_id)
);

CREATE SEQUENCE doc_numbers;
