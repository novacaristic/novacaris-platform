-- Build 68: what the clinician web app needs on top of Builds 62 and 66.
-- Client label on cases (e.g. "J.D. · MRN 1042"); keep it to the minimum staff need to pick the right chart.
ALTER TABLE nova_workspace_cases ADD COLUMN IF NOT EXISTS client_label text;
ALTER TABLE nova_workspace_cases ADD COLUMN IF NOT EXISTS created_by text;
UPDATE nova_workspace_cases SET client_label = 'Client ' || left(id::text, 8) WHERE client_label IS NULL;
-- Default keeps older writers (Build 62 store, local demo seed) working.
ALTER TABLE nova_workspace_cases ALTER COLUMN client_label SET DEFAULT 'Unlabeled client';
ALTER TABLE nova_workspace_cases ALTER COLUMN client_label SET NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'nova_workspace_cases_client_label_len') THEN
    ALTER TABLE nova_workspace_cases ADD CONSTRAINT nova_workspace_cases_client_label_len CHECK (char_length(client_label) BETWEEN 2 AND 80);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_nova_workspace_cases_tenant ON nova_workspace_cases (tenant_id, status, created_at DESC);

-- Allow editing a draft (or a note sent back with changes requested) to be audited.
ALTER TABLE nova_workspace_audit DROP CONSTRAINT IF EXISTS nova_workspace_audit_action_check;
ALTER TABLE nova_workspace_audit ADD CONSTRAINT nova_workspace_audit_action_check
  CHECK (action IN ('draft_created','draft_revised','compliance_checked','submitted_for_review','changes_requested','approved'));

CREATE INDEX IF NOT EXISTS idx_nova_workspace_notes_review ON nova_workspace_notes (tenant_id, status, updated_at);

-- Who returned a CareCall voicemail, and when.
CREATE TABLE IF NOT EXISTS nova_carecall_audit (
  event_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  call_sid text NOT NULL REFERENCES nova_carecall_calls(call_sid) ON DELETE RESTRICT,
  actor_reference text NOT NULL,
  action text NOT NULL CHECK (action IN ('callback_completed')),
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE OR REPLACE FUNCTION nova_carecall_audit_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'CARECALL_AUDIT_APPEND_ONLY'; END; $$;
DROP TRIGGER IF EXISTS trg_nova_carecall_audit_immutable ON nova_carecall_audit;
CREATE TRIGGER trg_nova_carecall_audit_immutable BEFORE UPDATE OR DELETE ON nova_carecall_audit
  FOR EACH ROW EXECUTE FUNCTION nova_carecall_audit_immutable();
