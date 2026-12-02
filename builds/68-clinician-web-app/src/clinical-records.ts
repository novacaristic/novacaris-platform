// Build 68 — read/edit operations the clinician web app needs, layered on the Build 61 workspace.
// Every call: human actor, tenant from the verified token, explicit policy check, tenant predicate in SQL.
import type { NoteContent, WorkspaceAuditEvent, WorkspaceContext, WorkspaceNote } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { WorkspaceError } from "../../61-nova-client-case-workspace/src/client-case-workspace";

export interface CaseSummary { id: string; clientLabel: string; status: "active" | "closed"; createdAt: string; openNotes: number; }
export interface CallSummary { callSid: string; fromNumber: string; receivedAt: string; hasVoicemail: boolean; voicemailSeconds: number | null; callbackCompletedAt: string | null; callbackCompletedBy: string | null; }
export interface ReviewItem { note: WorkspaceNote; clientLabel: string; }

export interface ClinicalRecordsStore {
  listCases(tenantId: string): Promise<CaseSummary[]>;
  createCase(input: { id: string; tenantId: string; clientLabel: string; createdBy: string }): Promise<CaseSummary>;
  listNotes(tenantId: string, caseId: string): Promise<WorkspaceNote[]>;
  getNote(tenantId: string, noteId: string): Promise<WorkspaceNote | null>;
  persistNoteAndAudit(note: WorkspaceNote, event: WorkspaceAuditEvent): Promise<void>;
  reviewQueue(tenantId: string, excludeAuthor: string): Promise<ReviewItem[]>;
  listCalls(tenantId: string): Promise<CallSummary[]>;
  completeCallback(input: { eventId: string; tenantId: string; callSid: string; actor: string; at: string }): Promise<boolean>;
}
export type RecordsPolicy = (context: WorkspaceContext, action: string) => Promise<boolean>;

const SECTIONS = ["situation", "intervention", "response", "plan"] as const;
function blockers(c: NoteContent): string[] { return SECTIONS.filter(s => c[s].trim().length < 8).map(s => "SECTION_INCOMPLETE:" + s.toUpperCase()); }
function cleanContent(c: unknown): NoteContent {
  if (!c || typeof c !== "object" || Array.isArray(c)) throw new WorkspaceError("NOTE_CONTENT_REQUIRED");
  const r = c as Record<string, unknown>; const out = {} as NoteContent;
  for (const s of SECTIONS) { const v = r[s]; if (typeof v !== "string" || v.length > 5000) throw new WorkspaceError("SECTION_INVALID:" + s.toUpperCase()); out[s] = v.trim(); }
  return out;
}

export class ClinicalRecords {
  constructor(private readonly store: ClinicalRecordsStore, private readonly authorize: RecordsPolicy,
    private readonly now: () => Date = () => new Date(), private readonly makeId: () => string = () => crypto.randomUUID()) {}

  private async allow(c: WorkspaceContext, action: string): Promise<void> {
    if (!c?.tenantId || !c.actor?.reference || !c.authorizationDecisionReference) throw new WorkspaceError("AUTH_CONTEXT_REQUIRED");
    if (c.actor.type !== "user") throw new WorkspaceError("HUMAN_ACTOR_REQUIRED");
    if (!(await this.authorize(c, action))) throw new WorkspaceError("POLICY_DENIED");
  }

  me(c: WorkspaceContext) { return { reference: c.actor.reference, role: c.actor.role, canReview: c.actor.role === "supervisor" || c.actor.role === "administrator",
    canBill: c.actor.role === "supervisor" || c.actor.role === "administrator" || c.actor.role === "owner",
    canManageBilling: c.actor.role === "administrator" || c.actor.role === "owner" }; }

  async listCases(c: WorkspaceContext) { await this.allow(c, "workspace.case.read"); return this.store.listCases(c.tenantId); }

  async createCase(c: WorkspaceContext, clientLabel: unknown) {
    await this.allow(c, "workspace.case.create");
    const label = typeof clientLabel === "string" ? clientLabel.trim().replace(/\s+/g, " ") : "";
    if (label.length < 2 || label.length > 80) throw new WorkspaceError("CLIENT_LABEL_INVALID");
    return this.store.createCase({ id: this.makeId(), tenantId: c.tenantId, clientLabel: label, createdBy: c.actor.reference });
  }

  async listNotes(c: WorkspaceContext, caseId: string) { await this.allow(c, "workspace.note.read"); return this.store.listNotes(c.tenantId, caseId); }

  async getNote(c: WorkspaceContext, noteId: string) {
    await this.allow(c, "workspace.note.read");
    const n = await this.store.getNote(c.tenantId, noteId); if (!n) throw new WorkspaceError("NOTE_NOT_FOUND"); return n;
  }

  /** Author edits their own draft, or a note a supervisor sent back. Optimistic version check prevents overwriting. */
  async reviseDraft(c: WorkspaceContext, noteId: string, input: { content: unknown; version: unknown }): Promise<WorkspaceNote> {
    await this.allow(c, "workspace.note.revise");
    const n = await this.store.getNote(c.tenantId, noteId); if (!n) throw new WorkspaceError("NOTE_NOT_FOUND");
    if (n.authorReference !== c.actor.reference) throw new WorkspaceError("AUTHOR_ONLY_POLICY_DENIED");
    if (n.status !== "draft" && n.status !== "changes_requested") throw new WorkspaceError("NOTE_STATE_INVALID");
    if (input.version !== n.version) throw new WorkspaceError("NOTE_VERSION_CONFLICT");
    const content = cleanContent(input.content);
    const updated: WorkspaceNote = { ...n, content, complianceBlockers: blockers(content), version: n.version + 1, updatedAt: this.now().toISOString() };
    await this.store.persistNoteAndAudit(updated, { eventId: this.makeId(), tenantId: c.tenantId, noteId: n.id, actorReference: c.actor.reference,
      action: "draft_revised", occurredAt: updated.updatedAt, authorizationDecisionReference: c.authorizationDecisionReference, details: { version: updated.version } });
    return updated;
  }

  async reviewQueue(c: WorkspaceContext) {
    await this.allow(c, "workspace.review.read");
    if (c.actor.role !== "supervisor" && c.actor.role !== "administrator") throw new WorkspaceError("SUPERVISOR_ROLE_REQUIRED");
    return this.store.reviewQueue(c.tenantId, c.actor.reference);
  }

  async listCalls(c: WorkspaceContext) { await this.allow(c, "carecall.read"); return this.store.listCalls(c.tenantId); }

  async completeCallback(c: WorkspaceContext, callSid: string) {
    await this.allow(c, "carecall.callback");
    if (!/^CA[0-9a-fA-F]{32}$/.test(callSid)) throw new WorkspaceError("CALL_SID_INVALID");
    const ok = await this.store.completeCallback({ eventId: this.makeId(), tenantId: c.tenantId, callSid, actor: c.actor.reference, at: this.now().toISOString() });
    if (!ok) throw new WorkspaceError("CALL_NOT_FOUND_OR_ALREADY_COMPLETED");
    return { callSid, callbackCompletedBy: c.actor.reference };
  }
}
