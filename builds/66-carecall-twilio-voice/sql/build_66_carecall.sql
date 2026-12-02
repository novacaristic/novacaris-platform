-- Build 66: CareCall inbound call log (metadata only; audio stays with the voice provider).
CREATE TABLE IF NOT EXISTS nova_carecall_calls (
  call_sid text PRIMARY KEY CHECK (call_sid ~ '^CA[0-9a-fA-F]{32}$'),
  tenant_id uuid NOT NULL,
  from_number text NOT NULL,
  to_number text NOT NULL,
  call_status text NOT NULL,
  received_at timestamptz NOT NULL,
  recording_sid text CHECK (recording_sid IS NULL OR recording_sid ~ '^RE[0-9a-fA-F]{32}$'),
  recording_duration_seconds integer CHECK (recording_duration_seconds IS NULL OR recording_duration_seconds >= 0),
  recording_status text,
  callback_completed_at timestamptz,
  callback_completed_by text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_nova_carecall_calls_tenant_time ON nova_carecall_calls (tenant_id, received_at DESC);
