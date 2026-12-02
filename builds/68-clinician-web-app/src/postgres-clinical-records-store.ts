import type { WorkspaceAuditEvent, WorkspaceNote } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { PostgresWorkspaceStore } from "../../62-nova-durable-workspace/src/postgres-workspace-store";
import type { CallSummary, CaseSummary, ClinicalRecordsStore, ReviewItem } from "./clinical-records";

interface QueryResult<Row> { rows: Row[]; rowCount: number | null; }
interface SqlClient { query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>; release(): void; }
interface SqlPool { connect(): Promise<SqlClient>; query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>; }

const iso = (v: Date | string | null) => v === null ? null : (v instanceof Date ? v : new Date(v)).toISOString();
const NOTE_COLUMNS = `n.id, n.tenant_id, n.case_id, n.author_reference, n.source, n.content, n.status, n.version,
  n.compliance_blockers, n.reviewer_reference, n.review_note, n.created_at, n.updated_at`;
interface NoteRow { id: string; tenant_id: string; case_id: string; author_reference: string; source: WorkspaceNote["source"]; content: WorkspaceNote["content"];
  status: WorkspaceNote["status"]; version: number; compliance_blockers: string[]; reviewer_reference: string | null; review_note: string | null;
  created_at: Date | string; updated_at: Date | string; client_label?: string; }
function mapNote(r: NoteRow): WorkspaceNote {
  return { id: r.id, tenantId: r.tenant_id, caseId: r.case_id, authorReference: r.author_reference, source: r.source, content: r.content,
    status: r.status, version: Number(r.version), complianceBlockers: r.compliance_blockers ?? [],
    ...(r.reviewer_reference ? { reviewerReference: r.reviewer_reference } : {}), ...(r.review_note ? { reviewNote: r.review_note } : {}),
    createdAt: iso(r.created_at)!, updatedAt: iso(r.updated_at)! };
}
interface CaseRow { id: string; client_label: string; status: "active" | "closed"; created_at: Date | string; open_notes: number | string; }
const mapCase = (r: CaseRow): CaseSummary => ({ id: r.id, clientLabel: r.client_label, status: r.status, createdAt: iso(r.created_at)!, openNotes: Number(r.open_notes ?? 0) });

export class PostgresClinicalRecordsStore implements ClinicalRecordsStore {
  private readonly workspace: PostgresWorkspaceStore;
  constructor(private readonly pool: SqlPool) { this.workspace = new PostgresWorkspaceStore(pool); }

  async listCases(tenantId: string): Promise<CaseSummary[]> {
    const r = await this.pool.query<CaseRow>(`SELECT c.id, c.client_label, c.status, c.created_at,
        (SELECT count(*) FROM nova_workspace_notes n WHERE n.tenant_id = c.tenant_id AND n.case_id = c.id AND n.status <> 'approved') AS open_notes
      FROM nova_workspace_cases c WHERE c.tenant_id = $1::uuid ORDER BY c.status, c.client_label LIMIT 500`, [tenantId]);
    return r.rows.map(mapCase);
  }
  async createCase(i: { id: string; tenantId: string; clientLabel: string; createdBy: string }): Promise<CaseSummary> {
    const r = await this.pool.query<CaseRow>(`INSERT INTO nova_workspace_cases (id, tenant_id, status, client_label, created_by)
      VALUES ($1::uuid, $2::uuid, 'active', $3, $4) RETURNING id, client_label, status, created_at, 0 AS open_notes`, [i.id, i.tenantId, i.clientLabel, i.createdBy]);
    return mapCase(r.rows[0]!);
  }
  async listNotes(tenantId: string, caseId: string): Promise<WorkspaceNote[]> {
    const r = await this.pool.query<NoteRow>(`SELECT ${NOTE_COLUMNS} FROM nova_workspace_notes n
      WHERE n.tenant_id = $1::uuid AND n.case_id = $2::uuid ORDER BY n.updated_at DESC LIMIT 200`, [tenantId, caseId]);
    return r.rows.map(mapNote);
  }
  getNote(tenantId: string, noteId: string) { return this.workspace.getNote(tenantId, noteId); }
  persistNoteAndAudit(note: WorkspaceNote, event: WorkspaceAuditEvent) { return this.workspace.persistNoteAndAudit(note, event); }
  async reviewQueue(tenantId: string, excludeAuthor: string): Promise<ReviewItem[]> {
    const r = await this.pool.query<NoteRow>(`SELECT ${NOTE_COLUMNS}, c.client_label FROM nova_workspace_notes n
      JOIN nova_workspace_cases c ON c.tenant_id = n.tenant_id AND c.id = n.case_id
      WHERE n.tenant_id = $1::uuid AND n.status = 'submitted_for_review' AND n.author_reference <> $2
      ORDER BY n.updated_at LIMIT 200`, [tenantId, excludeAuthor]);
    return r.rows.map(row => ({ note: mapNote(row), clientLabel: row.client_label ?? "" }));
  }
  async listCalls(tenantId: string): Promise<CallSummary[]> {
    const r = await this.pool.query<{ call_sid: string; from_number: string; received_at: Date | string; recording_sid: string | null;
      recording_duration_seconds: number | null; callback_completed_at: Date | string | null; callback_completed_by: string | null }>(
      `SELECT call_sid, from_number, received_at, recording_sid, recording_duration_seconds, callback_completed_at, callback_completed_by
       FROM nova_carecall_calls WHERE tenant_id = $1::uuid ORDER BY received_at DESC LIMIT 200`, [tenantId]);
    return r.rows.map(x => ({ callSid: x.call_sid, fromNumber: x.from_number, receivedAt: iso(x.received_at)!, hasVoicemail: Boolean(x.recording_sid),
      voicemailSeconds: x.recording_duration_seconds, callbackCompletedAt: iso(x.callback_completed_at), callbackCompletedBy: x.callback_completed_by }));
  }
  async completeCallback(i: { eventId: string; tenantId: string; callSid: string; actor: string; at: string }): Promise<boolean> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const u = await client.query(`UPDATE nova_carecall_calls SET callback_completed_at = $3::timestamptz, callback_completed_by = $4, updated_at = now()
        WHERE tenant_id = $1::uuid AND call_sid = $2 AND callback_completed_at IS NULL`, [i.tenantId, i.callSid, i.at, i.actor]);
      if (u.rowCount !== 1) { await client.query("ROLLBACK"); return false; }
      await client.query(`INSERT INTO nova_carecall_audit (event_id, tenant_id, call_sid, actor_reference, action, occurred_at)
        VALUES ($1::uuid, $2::uuid, $3, $4, 'callback_completed', $5::timestamptz)`, [i.eventId, i.tenantId, i.callSid, i.actor, i.at]);
      await client.query("COMMIT");
      return true;
    } catch (e) { try { await client.query("ROLLBACK"); } catch { /* ignore */ } throw e; }
    finally { client.release(); }
  }
}
