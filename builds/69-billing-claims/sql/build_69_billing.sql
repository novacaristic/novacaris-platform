-- Build 69: billing — sign-to-bill claims from approved notes, 837P batches.
CREATE TABLE IF NOT EXISTS nova_billing_settings (
  tenant_id uuid PRIMARY KEY,
  settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS nova_billing_services (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  code text NOT NULL CHECK (code ~ '^[A-Z0-9]{5}$'),
  modifiers text[] NOT NULL DEFAULT '{}',
  description text NOT NULL CHECK (char_length(description) BETWEEN 2 AND 120),
  unit_minutes integer NOT NULL CHECK (unit_minutes BETWEEN 1 AND 1440),
  rate_cents integer NOT NULL CHECK (rate_cents BETWEEN 0 AND 10000000),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS nova_billing_client_profiles (
  tenant_id uuid NOT NULL,
  case_id uuid NOT NULL,
  profile jsonb NOT NULL CHECK (jsonb_typeof(profile) = 'object'),
  updated_by text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, case_id),
  FOREIGN KEY (tenant_id, case_id) REFERENCES nova_workspace_cases(tenant_id, id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS nova_billing_batches (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  control_number integer NOT NULL CHECK (control_number BETWEEN 1 AND 999999999),
  claim_count integer NOT NULL,
  total_cents bigint NOT NULL,
  file_837p text NOT NULL,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, control_number)
);

CREATE TABLE IF NOT EXISTS nova_billing_claims (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  case_id uuid NOT NULL,
  note_id uuid NOT NULL,
  service_id uuid NOT NULL,
  service_date date NOT NULL,
  minutes integer NOT NULL CHECK (minutes BETWEEN 1 AND 1440),
  units integer NOT NULL CHECK (units BETWEEN 1 AND 999),
  diagnosis_codes text[] NOT NULL CHECK (cardinality(diagnosis_codes) BETWEEN 1 AND 12),
  place_of_service text NOT NULL CHECK (place_of_service ~ '^[0-9]{2}$'),
  charge_cents bigint NOT NULL CHECK (charge_cents >= 0),
  status text NOT NULL CHECK (status IN ('ready','batched','paid','denied','void')),
  batch_id uuid,
  paid_cents bigint,
  denial_reason text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, case_id) REFERENCES nova_workspace_cases(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, note_id) REFERENCES nova_workspace_notes(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, service_id) REFERENCES nova_billing_services(tenant_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id, batch_id) REFERENCES nova_billing_batches(tenant_id, id) ON DELETE RESTRICT
);
-- One live claim per note: prevents double billing the same service.
CREATE UNIQUE INDEX IF NOT EXISTS uq_nova_billing_claims_note_live ON nova_billing_claims (tenant_id, note_id) WHERE status <> 'void';
CREATE INDEX IF NOT EXISTS idx_nova_billing_claims_status ON nova_billing_claims (tenant_id, status, service_date);

CREATE TABLE IF NOT EXISTS nova_billing_audit (
  event_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  actor_reference text NOT NULL,
  action text NOT NULL CHECK (action IN ('settings_saved','service_saved','profile_saved','claim_created','claim_voided','batch_created','claim_paid','claim_denied')),
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION nova_billing_audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'BILLING_AUDIT_APPEND_ONLY'; END; $$;
DROP TRIGGER IF EXISTS trg_nova_billing_audit_immutable ON nova_billing_audit;
CREATE TRIGGER trg_nova_billing_audit_immutable BEFORE UPDATE OR DELETE ON nova_billing_audit
  FOR EACH ROW EXECUTE FUNCTION nova_billing_audit_immutable();
