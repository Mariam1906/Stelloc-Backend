-- All credentials are random bearer secrets; only SHA-256 digests reach storage.
CREATE TABLE organization_connection_codes (
  id UUID PRIMARY KEY,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  target_member_id UUID NOT NULL REFERENCES members(id),
  created_by UUID NOT NULL REFERENCES members(id),
  code_hash TEXT NOT NULL UNIQUE CHECK (length(code_hash) = 64),
  purpose TEXT NOT NULL DEFAULT 'organization_connection' CHECK (purpose = 'organization_connection'),
  expires_at TIMESTAMPTZ NOT NULL,
  redeemed_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX connection_codes_tenant_idx ON organization_connection_codes (organization_id, created_at);

CREATE TABLE connection_code_events (
  id UUID PRIMARY KEY,
  code_id UUID NOT NULL REFERENCES organization_connection_codes(id),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('issued', 'redeemed', 'revoked')),
  actor_member_id UUID REFERENCES members(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX connection_code_events_tenant_idx ON connection_code_events (organization_id, created_at);

CREATE TABLE api_rate_windows (
  bucket_hash TEXT PRIMARY KEY,
  window_started_at TIMESTAMPTZ NOT NULL,
  count INTEGER NOT NULL CHECK (count > 0)
);

-- A reservation happens BEFORE performing an externally visible financial action.
-- An uncertain outcome deliberately remains pending until manually reconciled.
CREATE TABLE financial_idempotency (
  organization_id TEXT NOT NULL,
  action TEXT NOT NULL,
  idempotency_key UUID NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (organization_id, action, idempotency_key)
);

CREATE TABLE background_jobs (
  id UUID PRIMARY KEY,
  organization_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('audit-index', 'transaction-reconcile', 'alert-notification')),
  payload JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts BETWEEN 1 AND 10),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_until TIMESTAMPTZ,
  result JSONB,
  error_code TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX background_jobs_claim_idx ON background_jobs (status, available_at, locked_until);
CREATE INDEX background_jobs_tenant_idx ON background_jobs (organization_id, created_at);
