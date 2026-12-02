import type { WorkspaceNote } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { PostgresWorkspaceStore } from "../../62-nova-durable-workspace/src/postgres-workspace-store";
import type { Batch, BillingService, BillingStore, Claim, ClaimStatus } from "./billing";
import type { BillingSettings, ClientBillingProfile } from "./x12-837p";

interface QueryResult<Row> { rows: Row[]; rowCount: number | null; }
interface SqlClient { query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>; release(): void; }
interface SqlPool { connect(): Promise<SqlClient>; query<Row = Record<string, unknown>>(sql: string, values?: unknown[]): Promise<QueryResult<Row>>; }
type Audit = { action: string; subjectId: string; details?: Record<string, unknown> };

const iso = (v: Date | string) => (v instanceof Date ? v : new Date(v)).toISOString();
const day = (v: Date | string) => v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);

export class PostgresBillingStore implements BillingStore {
  private readonly notes: PostgresWorkspaceStore;
  constructor(private readonly pool: SqlPool) { this.notes = new PostgresWorkspaceStore(pool); }

  private async tx<T>(fn: (c: SqlClient) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    try { await c.query("BEGIN"); const r = await fn(c); await c.query("COMMIT"); return r; }
    catch (e) { try { await c.query("ROLLBACK"); } catch { /* ignore */ } throw e; }
    finally { c.release(); }
  }
  private audit(c: SqlClient, tenantId: string, actor: string, a: Audit) {
    return c.query(`INSERT INTO nova_billing_audit (event_id, tenant_id, subject_id, actor_reference, action, details) VALUES ($1::uuid,$2::uuid,$3::uuid,$4,$5,$6::jsonb)`,
      [crypto.randomUUID(), tenantId, a.subjectId, actor, a.action, JSON.stringify(a.details ?? {})]);
  }

  async getSettings(tenantId: string) {
    const r = await this.pool.query<{ settings: Partial<BillingSettings> }>("SELECT settings FROM nova_billing_settings WHERE tenant_id=$1::uuid", [tenantId]);
    return r.rows[0]?.settings ?? null;
  }
  saveSettings(tenantId: string, s: BillingSettings, actor: string, a: Audit) {
    return this.tx(async c => {
      await c.query(`INSERT INTO nova_billing_settings (tenant_id, settings, updated_by) VALUES ($1::uuid,$2::jsonb,$3)
        ON CONFLICT (tenant_id) DO UPDATE SET settings=EXCLUDED.settings, updated_by=EXCLUDED.updated_by, updated_at=now()`, [tenantId, JSON.stringify(s), actor]);
      await this.audit(c, tenantId, actor, a);
    });
  }
  async listServices(tenantId: string): Promise<BillingService[]> {
    const r = await this.pool.query<{ id: string; code: string; modifiers: string[]; description: string; unit_minutes: number; rate_cents: number; active: boolean }>(
      "SELECT id, code, modifiers, description, unit_minutes, rate_cents, active FROM nova_billing_services WHERE tenant_id=$1::uuid ORDER BY active DESC, code", [tenantId]);
    return r.rows.map(x => ({ id: x.id, code: x.code, modifiers: x.modifiers, description: x.description, unitMinutes: x.unit_minutes, rateCents: x.rate_cents, active: x.active }));
  }
  saveService(tenantId: string, s: BillingService, actor: string, a: Audit) {
    return this.tx(async c => {
      await c.query(`INSERT INTO nova_billing_services (id, tenant_id, code, modifiers, description, unit_minutes, rate_cents, active)
        VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (id) DO UPDATE SET code=EXCLUDED.code, modifiers=EXCLUDED.modifiers, description=EXCLUDED.description,
          unit_minutes=EXCLUDED.unit_minutes, rate_cents=EXCLUDED.rate_cents, active=EXCLUDED.active
        WHERE nova_billing_services.tenant_id = EXCLUDED.tenant_id`,
        [s.id, tenantId, s.code, s.modifiers, s.description, s.unitMinutes, s.rateCents, s.active]);
      await this.audit(c, tenantId, actor, a);
    });
  }
  async getProfile(tenantId: string, caseId: string) {
    const r = await this.pool.query<{ profile: Partial<ClientBillingProfile> }>("SELECT profile FROM nova_billing_client_profiles WHERE tenant_id=$1::uuid AND case_id=$2::uuid", [tenantId, caseId]);
    return r.rows[0]?.profile ?? null;
  }
  saveProfile(tenantId: string, caseId: string, p: ClientBillingProfile, actor: string, a: Audit) {
    return this.tx(async c => {
      await c.query(`INSERT INTO nova_billing_client_profiles (tenant_id, case_id, profile, updated_by) VALUES ($1::uuid,$2::uuid,$3::jsonb,$4)
        ON CONFLICT (tenant_id, case_id) DO UPDATE SET profile=EXCLUDED.profile, updated_by=EXCLUDED.updated_by, updated_at=now()`, [tenantId, caseId, JSON.stringify(p), actor]);
      await this.audit(c, tenantId, actor, a);
    });
  }
  getNote(tenantId: string, noteId: string): Promise<WorkspaceNote | null> { return this.notes.getNote(tenantId, noteId); }

  insertClaim(cl: Claim, a: Audit) {
    return this.tx(async c => {
      await c.query(`INSERT INTO nova_billing_claims (id, tenant_id, case_id, note_id, service_id, service_date, minutes, units, diagnosis_codes, place_of_service, charge_cents, status, created_by)
        VALUES ($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6::date,$7,$8,$9,$10,$11,'ready',$12)`,
        [cl.id, cl.tenantId, cl.caseId, cl.noteId, cl.serviceId, cl.serviceDate, cl.minutes, cl.units, cl.diagnosisCodes, cl.placeOfService, cl.chargeCents, cl.createdBy]);
      await this.audit(c, cl.tenantId, cl.createdBy, a);
    });
  }
  private mapClaim(x: Record<string, unknown>): Claim & { clientLabel: string } {
    return { id: String(x.id), tenantId: String(x.tenant_id), caseId: String(x.case_id), noteId: String(x.note_id), serviceId: String(x.service_id),
      serviceDate: day(x.service_date as Date), minutes: Number(x.minutes), units: Number(x.units), diagnosisCodes: x.diagnosis_codes as string[],
      placeOfService: String(x.place_of_service), chargeCents: Number(x.charge_cents), status: x.status as ClaimStatus, batchId: (x.batch_id as string) ?? null,
      paidCents: x.paid_cents == null ? null : Number(x.paid_cents), denialReason: (x.denial_reason as string) ?? null,
      createdBy: String(x.created_by), createdAt: iso(x.created_at as Date), clientLabel: String(x.client_label ?? "") };
  }
  async listClaims(tenantId: string, status?: ClaimStatus) {
    const r = await this.pool.query(`SELECT b.*, c.client_label FROM nova_billing_claims b JOIN nova_workspace_cases c ON c.tenant_id=b.tenant_id AND c.id=b.case_id
      WHERE b.tenant_id=$1::uuid AND ($2::text IS NULL OR b.status=$2) ORDER BY b.service_date DESC, b.created_at DESC LIMIT 1000`, [tenantId, status ?? null]);
    return r.rows.map(x => this.mapClaim(x));
  }
  async getClaim(tenantId: string, claimId: string) {
    const r = await this.pool.query("SELECT b.*, '' AS client_label FROM nova_billing_claims b WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantId, claimId]);
    return r.rows[0] ? this.mapClaim(r.rows[0]) : null;
  }
  updateClaimStatus(tenantId: string, claimId: string, from: ClaimStatus, to: ClaimStatus, f: { paidCents?: number; denialReason?: string }, actor: string, a: Audit) {
    return this.tx(async c => {
      const u = await c.query(`UPDATE nova_billing_claims SET status=$4, paid_cents=COALESCE($5, paid_cents), denial_reason=COALESCE($6, denial_reason), updated_at=now()
        WHERE tenant_id=$1::uuid AND id=$2::uuid AND status=$3`, [tenantId, claimId, from, to, f.paidCents ?? null, f.denialReason ?? null]);
      if (u.rowCount !== 1) return false;
      await this.audit(c, tenantId, actor, a); return true;
    });
  }
  async nextControlNumber(tenantId: string) {
    const r = await this.pool.query<{ n: number }>("SELECT COALESCE(max(control_number),0)+1 AS n FROM nova_billing_batches WHERE tenant_id=$1::uuid", [tenantId]);
    return Number(r.rows[0]!.n);
  }
  createBatch(tenantId: string, b: Batch & { file837p: string }, claimIds: string[], actor: string, a: Audit) {
    return this.tx(async c => {
      await c.query(`INSERT INTO nova_billing_batches (id, tenant_id, control_number, claim_count, total_cents, file_837p, created_by) VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7)`,
        [b.id, tenantId, b.controlNumber, b.claimCount, b.totalCents, b.file837p, actor]);
      const u = await c.query(`UPDATE nova_billing_claims SET status='batched', batch_id=$2::uuid, updated_at=now() WHERE tenant_id=$1::uuid AND id = ANY($3::uuid[]) AND status='ready'`, [tenantId, b.id, claimIds]);
      if (u.rowCount !== claimIds.length) throw new Error("BATCH_CLAIMS_CHANGED_CONFLICT");
      await this.audit(c, tenantId, actor, a);
    });
  }
  async listBatches(tenantId: string): Promise<Batch[]> {
    const r = await this.pool.query<{ id: string; control_number: number; claim_count: number; total_cents: string; created_by: string; created_at: Date }>(
      "SELECT id, control_number, claim_count, total_cents, created_by, created_at FROM nova_billing_batches WHERE tenant_id=$1::uuid ORDER BY created_at DESC LIMIT 200", [tenantId]);
    return r.rows.map(x => ({ id: x.id, controlNumber: x.control_number, claimCount: x.claim_count, totalCents: Number(x.total_cents), createdBy: x.created_by, createdAt: iso(x.created_at) }));
  }
  async getBatchFile(tenantId: string, batchId: string) {
    const r = await this.pool.query<{ file_837p: string }>("SELECT file_837p FROM nova_billing_batches WHERE tenant_id=$1::uuid AND id=$2::uuid", [tenantId, batchId]);
    return r.rows[0]?.file_837p ?? null;
  }
}
