import type { CareCallStore } from "./carecall";

interface SqlPool { query(sql: string, values?: unknown[]): Promise<{ rowCount: number | null }>; }

export class PostgresCareCallStore implements CareCallStore {
  constructor(private readonly pool: SqlPool) {}
  async recordInboundCall(c: { tenantId: string; callSid: string; fromNumber: string; toNumber: string; callStatus: string; receivedAt: string }): Promise<void> {
    // Twilio retries webhooks; the unique call_sid makes this idempotent.
    await this.pool.query(
      `INSERT INTO nova_carecall_calls (tenant_id, call_sid, from_number, to_number, call_status, received_at)
       VALUES ($1::uuid, $2, $3, $4, $5, $6::timestamptz) ON CONFLICT (call_sid) DO NOTHING`,
      [c.tenantId, c.callSid, c.fromNumber, c.toNumber, c.callStatus, c.receivedAt]);
  }
  async recordVoicemail(v: { tenantId: string; callSid: string; recordingSid: string; durationSeconds: number; recordingStatus: string }): Promise<void> {
    await this.pool.query(
      `UPDATE nova_carecall_calls SET recording_sid = $2, recording_duration_seconds = $3, recording_status = $4, updated_at = now()
       WHERE call_sid = $1 AND ($5 = '' OR tenant_id = NULLIF($5, '')::uuid)`,
      [v.callSid, v.recordingSid, v.durationSeconds, v.recordingStatus, v.tenantId]);
  }
}
