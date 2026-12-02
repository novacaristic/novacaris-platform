import { describe, expect, it, vi } from "vitest";
import type { WorkspaceAuditEvent, WorkspaceContext, WorkspaceNote } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { ClinicalRecords, type ClinicalRecordsStore } from "../src/clinical-records";
import { RecordsApi } from "../src/records-api";

const T = "68000000-0000-4000-8000-000000000001";
const ctx = (ref: string, role: WorkspaceContext["actor"]["role"]): WorkspaceContext => ({ tenantId: T, actor: { type: "user", reference: ref, role }, authorizationDecisionReference: "d" });
const clin = ctx("clin-1", "clinician"), sup = ctx("sup-1", "supervisor");
const content = { situation: "Resident asked for help.", intervention: "Staff reviewed coping plan.", response: "Resident engaged well.", plan: "Follow up tomorrow." };
function note(over: Partial<WorkspaceNote> = {}): WorkspaceNote {
  return { id: "68000000-0000-4000-8000-0000000000a1", tenantId: T, caseId: "68000000-0000-4000-8000-0000000000c1", authorReference: "clin-1", source: "human",
    content, status: "draft", version: 1, complianceBlockers: [], createdAt: "2026-12-02T00:00:00Z", updatedAt: "2026-12-02T00:00:00Z", ...over };
}
function setup(n: WorkspaceNote | null = note(), allow = true) {
  const saved: Array<[WorkspaceNote, WorkspaceAuditEvent]> = [];
  const store: ClinicalRecordsStore = {
    listCases: vi.fn(async () => []), createCase: vi.fn(async i => ({ id: i.id, clientLabel: i.clientLabel, status: "active" as const, createdAt: "x", openNotes: 0 })),
    listNotes: vi.fn(async () => []), getNote: vi.fn(async (t, id) => (n && n.tenantId === t && n.id === id ? n : null)),
    persistNoteAndAudit: vi.fn(async (a, b) => { saved.push([a, b]); }), reviewQueue: vi.fn(async () => []),
    listCalls: vi.fn(async () => []), completeCallback: vi.fn(async () => true),
  };
  const policy = vi.fn(async () => allow);
  return { records: new ClinicalRecords(store, policy, () => new Date("2026-12-02T12:00:00Z"), () => "68000000-0000-4000-8000-0000000000ee"), store, saved, policy };
}

describe("Build 68 clinical records", () => {
  it("author revises own draft; version bumps and the edit is audited", async () => {
    const { records, saved } = setup();
    const r = await records.reviseDraft(clin, note().id, { content: { ...content, plan: "Call case manager Friday." }, version: 1 });
    expect(r.version).toBe(2);
    expect(r.content.plan).toBe("Call case manager Friday.");
    expect(saved[0]![1].action).toBe("draft_revised");
  });
  it("blocks editing someone else's note, stale versions, and submitted/approved notes", async () => {
    await expect(setup().records.reviseDraft(ctx("clin-2", "clinician"), note().id, { content, version: 1 })).rejects.toThrow("AUTHOR_ONLY_POLICY_DENIED");
    await expect(setup().records.reviseDraft(clin, note().id, { content, version: 0 })).rejects.toThrow("NOTE_VERSION_CONFLICT");
    await expect(setup(note({ status: "submitted_for_review" })).records.reviseDraft(clin, note().id, { content, version: 1 })).rejects.toThrow("NOTE_STATE_INVALID");
    await expect(setup(note({ status: "approved" })).records.reviseDraft(clin, note().id, { content, version: 1 })).rejects.toThrow("NOTE_STATE_INVALID");
  });
  it("allows revising after a supervisor requests changes", async () => {
    const r = await setup(note({ status: "changes_requested" })).records.reviseDraft(clin, note().id, { content, version: 1 });
    expect(r.status).toBe("changes_requested");
  });
  it("review queue is supervisor/admin only and excludes the reviewer's own notes", async () => {
    const { records, store } = setup();
    await expect(records.reviewQueue(clin)).rejects.toThrow("SUPERVISOR_ROLE_REQUIRED");
    await records.reviewQueue(sup);
    expect(store.reviewQueue).toHaveBeenCalledWith(T, "sup-1");
  });
  it("validates client labels and call SIDs; denies when policy denies; refuses agents", async () => {
    const { records } = setup();
    await expect(records.createCase(sup, " ")).rejects.toThrow("CLIENT_LABEL_INVALID");
    expect((await records.createCase(sup, "  J.D.   MRN 1042 ")).clientLabel).toBe("J.D. MRN 1042");
    await expect(records.completeCallback(clin, "not-a-sid")).rejects.toThrow("CALL_SID_INVALID");
    await expect(setup(note(), false).records.listCases(clin)).rejects.toThrow("POLICY_DENIED");
    await expect(records.listCases({ ...clin, actor: { type: "agent", reference: "a", role: "agent" } })).rejects.toThrow("HUMAN_ACTOR_REQUIRED");
  });
  it("API maps routes and errors, rejects bad IDs, requires identity", async () => {
    const { records } = setup();
    expect((await new RecordsApi(async () => null, records).handle({ method: "GET", path: "/api/records/cases" })).status).toBe(401);
    const api = new RecordsApi(async () => clin, records);
    expect((await api.handle({ method: "GET", path: "/api/records/me" })).body).toEqual({ item: { reference: "clin-1", role: "clinician", canReview: false, canBill: false, canManageBilling: false } });
    expect((await api.handle({ method: "GET", path: "/api/records/notes/../../etc" })).status).toBe(404);
    expect((await api.handle({ method: "GET", path: "/api/records/cases/not-a-uuid/notes" })).status).toBe(400);
    expect((await api.handle({ method: "GET", path: "/api/records/review-queue" })).status).toBe(403);
    expect((await api.handle({ method: "POST", path: `/api/records/notes/${note().id}/revise`, body: { content, version: 9 } })).status).toBe(409);
  });
});
