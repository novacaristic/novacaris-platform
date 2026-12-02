// Build 69 — billing. Sign-to-bill: a claim can only be created from a supervisor-APPROVED note,
// at most one live claim per note, and every claim must pass pre-bill checks before it can go in a batch.
import type { WorkspaceContext, WorkspaceNote } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { WorkspaceError } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { build837P, type BillingSettings, type ClaimLine, type ClientBillingProfile } from "./x12-837p";

export interface BillingService { id: string; code: string; modifiers: string[]; description: string; unitMinutes: number; rateCents: number; active: boolean; }
export type ClaimStatus = "ready" | "batched" | "paid" | "denied" | "void";
export interface Claim {
  id: string; tenantId: string; caseId: string; noteId: string; serviceId: string; serviceDate: string; minutes: number; units: number;
  diagnosisCodes: string[]; placeOfService: string; chargeCents: number; status: ClaimStatus; batchId: string | null;
  paidCents: number | null; denialReason: string | null; createdBy: string; createdAt: string;
}
export interface ClaimView extends Claim { clientLabel: string; serviceCode: string; checks: string[]; }
export interface Batch { id: string; controlNumber: number; claimCount: number; totalCents: number; createdBy: string; createdAt: string; }
type Audit = { action: string; subjectId: string; details?: Record<string, unknown> };

export interface BillingStore {
  getSettings(tenantId: string): Promise<Partial<BillingSettings> | null>;
  saveSettings(tenantId: string, s: BillingSettings, actor: string, audit: Audit): Promise<void>;
  listServices(tenantId: string): Promise<BillingService[]>;
  saveService(tenantId: string, s: BillingService, actor: string, audit: Audit): Promise<void>;
  getProfile(tenantId: string, caseId: string): Promise<Partial<ClientBillingProfile> | null>;
  saveProfile(tenantId: string, caseId: string, p: ClientBillingProfile, actor: string, audit: Audit): Promise<void>;
  getNote(tenantId: string, noteId: string): Promise<WorkspaceNote | null>;
  insertClaim(c: Claim, audit: Audit): Promise<void>;
  listClaims(tenantId: string, status?: ClaimStatus): Promise<Array<Claim & { clientLabel: string }>>;
  getClaim(tenantId: string, claimId: string): Promise<Claim | null>;
  updateClaimStatus(tenantId: string, claimId: string, from: ClaimStatus, to: ClaimStatus, fields: { paidCents?: number; denialReason?: string }, actor: string, audit: Audit): Promise<boolean>;
  createBatch(tenantId: string, batch: Batch & { file837p: string }, claimIds: string[], actor: string, audit: Audit): Promise<void>;
  nextControlNumber(tenantId: string): Promise<number>;
  listBatches(tenantId: string): Promise<Batch[]>;
  getBatchFile(tenantId: string, batchId: string): Promise<string | null>;
}
export type BillingPolicy = (context: WorkspaceContext, action: string) => Promise<boolean>;

/* ---------- validation ---------- */
const txt = (v: unknown, min: number, max: number, code: string) => { const s = typeof v === "string" ? v.trim().replace(/\s+/g, " ") : ""; if (s.length < min || s.length > max) throw new WorkspaceError(code); return s; };
const match = (v: unknown, re: RegExp, code: string) => { const s = typeof v === "string" ? v.trim() : ""; if (!re.test(s)) throw new WorkspaceError(code); return s; };
/** NPI check digit (Luhn over "80840" + first 9 digits). */
export function validNpi(npi: string): boolean {
  if (!/^\d{10}$/.test(npi)) return false;
  const base = "80840" + npi.slice(0, 9); let sum = 0;
  for (let i = 0; i < base.length; i++) { let d = Number(base[base.length - 1 - i]); if (i % 2 === 0) { d *= 2; if (d > 9) d -= 9; } sum += d; }
  return (10 - (sum % 10)) % 10 === Number(npi[9]);
}
const ICD10 = /^[A-TV-Z][0-9][0-9A-Z](\.?[0-9A-Z]{1,4})?$/i;
const STATE = /^[A-Z]{2}$/i, ZIP = /^\d{5}(\d{4})?$/, ID15 = /^[A-Z0-9]{2,15}$/i;
const isoDate = (v: unknown, code: string) => { const s = match(v, /^\d{4}-\d{2}-\d{2}$/, code); if (Number.isNaN(Date.parse(s + "T00:00:00Z"))) throw new WorkspaceError(code); return s; };

export function cleanSettings(v: unknown): BillingSettings {
  const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const npi = match(r.npi, /^\d{10}$/, "NPI_INVALID"); if (!validNpi(npi)) throw new WorkspaceError("NPI_CHECK_DIGIT_INVALID");
  return {
    billingProviderName: txt(r.billingProviderName, 2, 60, "PROVIDER_NAME_INVALID"), npi,
    taxId: match(String(r.taxId ?? "").replace(/-/g, ""), /^\d{9}$/, "TAX_ID_INVALID"),
    ...(r.taxonomy ? { taxonomy: match(r.taxonomy, /^[0-9A-Z]{9}X$/i, "TAXONOMY_INVALID").toUpperCase() } : {}),
    address1: txt(r.address1, 2, 55, "ADDRESS_INVALID"), city: txt(r.city, 2, 30, "CITY_INVALID"),
    state: match(r.state, STATE, "STATE_INVALID").toUpperCase(), zip: match(String(r.zip ?? "").replace(/-/g, ""), ZIP, "ZIP_INVALID"),
    submitterId: match(r.submitterId, ID15, "SUBMITTER_ID_INVALID"), submitterName: txt(r.submitterName, 2, 60, "SUBMITTER_NAME_INVALID"),
    contactName: txt(r.contactName, 2, 60, "CONTACT_NAME_INVALID"), contactPhone: match(String(r.contactPhone ?? "").replace(/\D/g, ""), /^\d{10}$/, "CONTACT_PHONE_INVALID"),
    receiverId: match(r.receiverId, ID15, "RECEIVER_ID_INVALID"), receiverName: txt(r.receiverName, 2, 60, "RECEIVER_NAME_INVALID"),
    payerName: txt(r.payerName, 2, 60, "PAYER_NAME_INVALID"), payerId: match(r.payerId, /^[A-Z0-9]{2,80}$/i, "PAYER_ID_INVALID"),
    usageIndicator: r.usageIndicator === "P" ? "P" : "T",
  };
}
export function cleanProfile(v: unknown): ClientBillingProfile {
  const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const dob = isoDate(r.dob, "DOB_INVALID"); if (dob > new Date().toISOString().slice(0, 10)) throw new WorkspaceError("DOB_INVALID");
  return {
    lastName: txt(r.lastName, 1, 60, "LAST_NAME_INVALID"), firstName: txt(r.firstName, 1, 35, "FIRST_NAME_INVALID"), dob,
    gender: r.gender === "M" || r.gender === "F" ? r.gender : "U", memberId: match(r.memberId, /^[A-Z0-9]{3,30}$/i, "MEMBER_ID_INVALID").toUpperCase(),
    address1: txt(r.address1, 2, 55, "ADDRESS_INVALID"), city: txt(r.city, 2, 30, "CITY_INVALID"),
    state: match(r.state, STATE, "STATE_INVALID").toUpperCase(), zip: match(String(r.zip ?? "").replace(/-/g, ""), ZIP, "ZIP_INVALID"),
  };
}
/** Midpoint rule: a unit counts once at least half of it was provided (e.g. 15-minute units: 8 min = 1, 23 min = 2). */
export function unitsFor(minutes: number, unitMinutes: number): number {
  return Math.floor(minutes / unitMinutes) + ((minutes % unitMinutes) * 2 >= unitMinutes ? 1 : 0);
}

/** Pre-bill checks, written as plain-language reasons a payer would deny the claim. */
export function prebillChecks(c: Claim, ctx: { settings: Partial<BillingSettings> | null; profile: Partial<ClientBillingProfile> | null; service: BillingService | undefined; noteStatus: string | undefined; today: string }): string[] {
  const out: string[] = [];
  if (ctx.noteStatus !== "approved") out.push("Note is not approved");
  try { cleanSettings(ctx.settings); } catch { out.push("Agency billing settings are incomplete"); }
  try { cleanProfile(ctx.profile); } catch { out.push("Client billing info is incomplete"); }
  if (!ctx.service) out.push("Service code not found");
  else if (!ctx.service.active) out.push("Service code is inactive");
  if (c.serviceDate > ctx.today) out.push("Service date is in the future");
  const ageDays = (Date.parse(ctx.today) - Date.parse(c.serviceDate)) / 86400000;
  if (ageDays > 180) out.push("Service is over 180 days old; check the payer's timely filing limit");
  if (c.units < 1) out.push("Minutes are below one billable unit");
  if (!c.diagnosisCodes.length || c.diagnosisCodes.some(d => !ICD10.test(d))) out.push("Diagnosis code missing or invalid");
  return out;
}

export class Billing {
  constructor(private readonly store: BillingStore, private readonly authorize: BillingPolicy,
    private readonly now: () => Date = () => new Date(), private readonly makeId: () => string = () => crypto.randomUUID()) {}
  private async allow(c: WorkspaceContext, action: string) {
    if (!c?.tenantId || !c.actor?.reference || !c.authorizationDecisionReference) throw new WorkspaceError("AUTH_CONTEXT_REQUIRED");
    if (c.actor.type !== "user") throw new WorkspaceError("HUMAN_ACTOR_REQUIRED");
    if (!(await this.authorize(c, action))) throw new WorkspaceError("POLICY_DENIED");
  }
  private today() { return this.now().toISOString().slice(0, 10); }

  async getSettings(c: WorkspaceContext) { await this.allow(c, "billing.read"); return this.store.getSettings(c.tenantId); }
  async saveSettings(c: WorkspaceContext, v: unknown) {
    await this.allow(c, "billing.manage"); const s = cleanSettings(v);
    await this.store.saveSettings(c.tenantId, s, c.actor.reference, { action: "settings_saved", subjectId: c.tenantId, details: { usageIndicator: s.usageIndicator } }); return s;
  }
  async listServices(c: WorkspaceContext) { await this.allow(c, "billing.read"); return this.store.listServices(c.tenantId); }
  async saveService(c: WorkspaceContext, v: unknown) {
    await this.allow(c, "billing.manage");
    const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    const mods = Array.isArray(r.modifiers) ? r.modifiers : typeof r.modifiers === "string" ? r.modifiers.split(/[\s,]+/) : [];
    const modifiers = mods.map(m => String(m).trim().toUpperCase()).filter(Boolean);
    if (modifiers.length > 4 || modifiers.some(m => !/^[A-Z0-9]{2}$/.test(m))) throw new WorkspaceError("MODIFIERS_INVALID");
    const unitMinutes = Number(r.unitMinutes), rate = Math.round(Number(r.rate) * 100);
    if (!Number.isInteger(unitMinutes) || unitMinutes < 1 || unitMinutes > 1440) throw new WorkspaceError("UNIT_MINUTES_INVALID");
    if (!Number.isFinite(rate) || rate < 0 || rate > 10000000) throw new WorkspaceError("RATE_INVALID");
    const id = typeof r.id === "string" && /^[0-9a-f-]{36}$/i.test(r.id) ? r.id : this.makeId();
    const s: BillingService = { id, code: match(String(r.code ?? "").toUpperCase(), /^[A-Z0-9]{5}$/, "SERVICE_CODE_INVALID"), modifiers,
      description: txt(r.description, 2, 120, "DESCRIPTION_INVALID"), unitMinutes, rateCents: rate, active: r.active !== false };
    await this.store.saveService(c.tenantId, s, c.actor.reference, { action: "service_saved", subjectId: id, details: { code: s.code } }); return s;
  }
  async getProfile(c: WorkspaceContext, caseId: string) { await this.allow(c, "billing.read"); return this.store.getProfile(c.tenantId, caseId); }
  async saveProfile(c: WorkspaceContext, caseId: string, v: unknown) {
    await this.allow(c, "billing.manage"); const p = cleanProfile(v);
    await this.store.saveProfile(c.tenantId, caseId, p, c.actor.reference, { action: "profile_saved", subjectId: caseId }); return p;
  }

  async createClaim(c: WorkspaceContext, v: unknown): Promise<ClaimView> {
    await this.allow(c, "billing.claim.create");
    const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    const noteId = match(r.noteId, /^[0-9a-f-]{36}$/i, "NOTE_ID_INVALID");
    const note = await this.store.getNote(c.tenantId, noteId);
    if (!note) throw new WorkspaceError("NOTE_NOT_FOUND");
    if (note.status !== "approved") throw new WorkspaceError("NOTE_NOT_APPROVED_STATE_INVALID"); // sign-to-bill
    const services = await this.store.listServices(c.tenantId);
    const service = services.find(s => s.id === r.serviceId && s.active);
    if (!service) throw new WorkspaceError("SERVICE_NOT_FOUND");
    const serviceDate = isoDate(r.serviceDate, "SERVICE_DATE_INVALID");
    if (serviceDate > this.today()) throw new WorkspaceError("SERVICE_DATE_INVALID");
    const minutes = Number(r.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new WorkspaceError("MINUTES_INVALID");
    const units = unitsFor(minutes, service.unitMinutes);
    if (units < 1) throw new WorkspaceError("MINUTES_BELOW_ONE_UNIT_INVALID");
    const dxRaw = Array.isArray(r.diagnosisCodes) ? r.diagnosisCodes : String(r.diagnosisCodes ?? "").split(/[\s,]+/);
    const diagnosisCodes = [...new Set(dxRaw.map(d => String(d).trim().toUpperCase()).filter(Boolean))];
    if (!diagnosisCodes.length || diagnosisCodes.length > 12 || diagnosisCodes.some(d => !ICD10.test(d))) throw new WorkspaceError("DIAGNOSIS_CODES_INVALID");
    const placeOfService = match(r.placeOfService ?? "11", /^\d{2}$/, "PLACE_OF_SERVICE_INVALID");
    const claim: Claim = { id: this.makeId(), tenantId: c.tenantId, caseId: note.caseId, noteId, serviceId: service.id, serviceDate, minutes, units,
      diagnosisCodes, placeOfService, chargeCents: units * service.rateCents, status: "ready", batchId: null, paidCents: null, denialReason: null,
      createdBy: c.actor.reference, createdAt: this.now().toISOString() };
    try { await this.store.insertClaim(claim, { action: "claim_created", subjectId: claim.id, details: { noteId, code: service.code, units } }); }
    catch (e) { if (e instanceof Error && /uq_nova_billing_claims_note_live|duplicate key/.test(e.message)) throw new WorkspaceError("NOTE_ALREADY_BILLED"); throw e; }
    return (await this.listClaims(c)).find(x => x.id === claim.id)!;
  }

  async listClaims(c: WorkspaceContext, status?: ClaimStatus): Promise<ClaimView[]> {
    await this.allow(c, "billing.read");
    const [claims, services, settings] = await Promise.all([this.store.listClaims(c.tenantId, status), this.store.listServices(c.tenantId), this.store.getSettings(c.tenantId)]);
    const profiles = new Map<string, Partial<ClientBillingProfile> | null>();
    const out: ClaimView[] = [];
    for (const cl of claims) {
      if (!profiles.has(cl.caseId)) profiles.set(cl.caseId, await this.store.getProfile(c.tenantId, cl.caseId));
      const service = services.find(s => s.id === cl.serviceId);
      const checks = cl.status === "ready" ? prebillChecks(cl, { settings, profile: profiles.get(cl.caseId) ?? null, service, noteStatus: (await this.store.getNote(c.tenantId, cl.noteId))?.status, today: this.today() }) : [];
      out.push({ ...cl, serviceCode: service ? [service.code, ...service.modifiers].join("-") : "?", checks });
    }
    return out;
  }

  async voidClaim(c: WorkspaceContext, claimId: string) {
    await this.allow(c, "billing.claim.create");
    if (!(await this.store.updateClaimStatus(c.tenantId, claimId, "ready", "void", {}, c.actor.reference, { action: "claim_voided", subjectId: claimId }))) throw new WorkspaceError("CLAIM_NOT_READY_STATE_INVALID");
  }

  /** Batches every ready claim that passes all checks into one 837P file. Claims with problems stay ready. */
  async createBatch(c: WorkspaceContext): Promise<{ batch: Batch; skipped: number }> {
    await this.allow(c, "billing.batch.create");
    const settings = await this.store.getSettings(c.tenantId);
    const s = (() => { try { return cleanSettings(settings); } catch { throw new WorkspaceError("BILLING_SETTINGS_INCOMPLETE_INVALID"); } })();
    const ready = await this.listClaims(c, "ready");
    const clean = ready.filter(x => x.checks.length === 0);
    if (!clean.length) throw new WorkspaceError("NO_CLAIMS_READY_INVALID");
    const services = await this.store.listServices(c.tenantId);
    const lines: ClaimLine[] = [];
    for (const cl of clean) {
      const svc = services.find(x => x.id === cl.serviceId)!;
      lines.push({ claimId: cl.id, serviceDate: cl.serviceDate, code: svc.code, modifiers: svc.modifiers, units: cl.units, chargeCents: cl.chargeCents,
        diagnosisCodes: cl.diagnosisCodes, placeOfService: cl.placeOfService, client: cleanProfile(await this.store.getProfile(c.tenantId, cl.caseId)) });
    }
    const controlNumber = await this.store.nextControlNumber(c.tenantId);
    const batch: Batch = { id: this.makeId(), controlNumber, claimCount: lines.length, totalCents: lines.reduce((t, l) => t + l.chargeCents, 0), createdBy: c.actor.reference, createdAt: this.now().toISOString() };
    const file837p = build837P({ settings: s, claims: lines, controlNumber, now: this.now() });
    await this.store.createBatch(c.tenantId, { ...batch, file837p }, clean.map(x => x.id), c.actor.reference, { action: "batch_created", subjectId: batch.id, details: { claims: lines.length, usage: s.usageIndicator } });
    return { batch, skipped: ready.length - clean.length };
  }
  async listBatches(c: WorkspaceContext) { await this.allow(c, "billing.read"); return this.store.listBatches(c.tenantId); }
  async getBatchFile(c: WorkspaceContext, batchId: string) {
    await this.allow(c, "billing.batch.create");
    const f = await this.store.getBatchFile(c.tenantId, batchId); if (!f) throw new WorkspaceError("BATCH_NOT_FOUND"); return f;
  }
  async recordOutcome(c: WorkspaceContext, claimId: string, v: unknown) {
    await this.allow(c, "billing.claim.create");
    const r = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
    if (r.outcome === "paid") {
      const paid = Math.round(Number(r.paidAmount) * 100); if (!Number.isFinite(paid) || paid < 0) throw new WorkspaceError("PAID_AMOUNT_INVALID");
      if (!(await this.store.updateClaimStatus(c.tenantId, claimId, "batched", "paid", { paidCents: paid }, c.actor.reference, { action: "claim_paid", subjectId: claimId, details: { paidCents: paid } }))) throw new WorkspaceError("CLAIM_NOT_BATCHED_STATE_INVALID");
    } else if (r.outcome === "denied") {
      const reason = txt(r.reason, 2, 200, "DENIAL_REASON_REQUIRED");
      if (!(await this.store.updateClaimStatus(c.tenantId, claimId, "batched", "denied", { denialReason: reason }, c.actor.reference, { action: "claim_denied", subjectId: claimId }))) throw new WorkspaceError("CLAIM_NOT_BATCHED_STATE_INVALID");
    } else throw new WorkspaceError("OUTCOME_INVALID");
  }
}
