-- 004: grounded retrieval, prompt registry, AI interaction log (usage/cost), feedback, and the bounded
-- agent's runs, steps (checkpoints) and approvals. Every row carries org/branch so the same scope rules
-- as the REST API apply to retrieval and tools.
CREATE TABLE ai_documents (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id),
  branch_id    uuid REFERENCES branches(id),        -- NULL: visible to every branch of the organization
  source_type  text NOT NULL,                       -- vendor, purchase_order, vendor_invoice, item, policy...
  source_id    text NOT NULL,
  permission   text NOT NULL,                       -- permission needed to retrieve it (lib/permissions.ts)
  title        text NOT NULL,
  content_hash text NOT NULL,
  pipeline_version text NOT NULL,
  indexed_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, source_type, source_id)
);
CREATE TABLE ai_chunks (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id uuid NOT NULL REFERENCES ai_documents(id) ON DELETE CASCADE,
  ordinal     int NOT NULL,
  text        text NOT NULL,
  embedding   real[] NOT NULL,
  tsv         tsvector GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED,
  UNIQUE (document_id, ordinal)
);
CREATE INDEX ai_chunks_tsv_idx ON ai_chunks USING gin (tsv);

CREATE TABLE ai_interactions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL REFERENCES organizations(id),
  user_id       uuid NOT NULL REFERENCES users(id),
  kind          text NOT NULL CHECK (kind IN ('assistant', 'agent_plan')),
  conversation_id uuid NOT NULL,
  question      text NOT NULL,
  answer        text,
  citations     jsonb NOT NULL DEFAULT '[]',
  facts         jsonb NOT NULL DEFAULT '[]',
  suggestions   jsonb NOT NULL DEFAULT '[]',
  status        text NOT NULL CHECK (status IN ('ok', 'refused', 'degraded', 'error', 'cancelled')),
  provider      text,
  model         text,
  prompt_version text,
  input_tokens  int NOT NULL DEFAULT 0,
  output_tokens int NOT NULL DEFAULT 0,
  cost_micros   bigint NOT NULL DEFAULT 0,
  latency_ms    int,
  retrieved     int NOT NULL DEFAULT 0,
  flags         text[] NOT NULL DEFAULT '{}',        -- e.g. prompt_injection_suspected
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ai_interactions_user_idx ON ai_interactions (user_id, created_at DESC);
CREATE INDEX ai_interactions_conv_idx ON ai_interactions (conversation_id, created_at);
CREATE TABLE ai_feedback (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  interaction_id uuid NOT NULL REFERENCES ai_interactions(id),
  user_id        uuid NOT NULL REFERENCES users(id),
  rating         text NOT NULL CHECK (rating IN ('up', 'down')),
  correction     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (interaction_id, user_id)
);

CREATE TABLE agent_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  goal        text NOT NULL,
  status      text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'awaiting_approval', 'executing', 'completed', 'failed', 'rejected', 'cancelled')),
  plan        jsonb NOT NULL,
  cursor      int NOT NULL DEFAULT 0,               -- checkpoint: index of the next step to execute
  state       jsonb NOT NULL DEFAULT '{}',          -- outputs of finished steps, for later steps
  prompt_version text,
  error       text,
  version     int NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE agent_steps (
  id         bigserial PRIMARY KEY,
  run_id     uuid NOT NULL REFERENCES agent_runs(id),
  ordinal    int NOT NULL,
  tool       text NOT NULL,
  args       jsonb NOT NULL,
  consequential boolean NOT NULL,
  status     text NOT NULL CHECK (status IN ('ok', 'error', 'denied', 'awaiting_approval', 'approved', 'rejected')),
  output     jsonb,
  error      text,
  approved_by uuid REFERENCES users(id),
  duration_ms int,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX agent_steps_run_idx ON agent_steps (run_id, ordinal);
