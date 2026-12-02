import { afterAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { applyMigrations } from "../../67-aws-hipaa-deployment/src/migrate";
import { ClientCaseWorkspace, type WorkspaceContext } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { PostgresWorkspaceStore } from "../../62-nova-durable-workspace/src/postgres-workspace-store";
import { ClinicalRecords } from "../src/clinical-records";
import { PostgresClinicalRecordsStore } from "../src/postgres-clinical-records-store";

const databaseUrl = process.env.DATABASE_URL;
const pool = databaseUrl ? new Pool({ connectionString: databaseUrl, max: 3 }) : undefined;
afterAll(async () => { await pool?.end(); });
const content = { situation: "Resident reported trouble sleeping.", intervention: "Staff reviewed sleep hygiene steps.", response: "Resident agreed to try a routine.", plan: "Check in at morning shift." };

describe("Build 68 on live PostgreSQL", () => {
  it.skipIf(!pool)("full flow: create client, draft, revise, submit, queue, approve, tenant isolation, callback audit", async () => {
    await applyMigrations(pool!, process.cwd());
    const tenant = crypto.randomUUID(), other = crypto.randomUUID();
    const c = (ref: string, role: WorkspaceContext["actor"]["role"], t = tenant): WorkspaceContext => ({ tenantId: t, actor: { type: "user", reference: ref, role }, authorizationDecisionReference: "dec" });
    const allow = async () => true;
    const records = new ClinicalRecords(new PostgresClinicalRecordsStore(pool!), allow);
    const workspace = new ClientCaseWorkspace(new PostgresWorkspaceStore(pool!), allow);

    const client = await records.createCase(c("sup", "supervisor"), "J.D. · MRN 1042");
    const draft = await workspace.createDraft(c("clin", "clinician"), { caseId: client.id, content: { ...content, plan: "tbd" }, source: "human" });
    expect(draft.complianceBlockers).toEqual(["SECTION_INCOMPLETE:PLAN"]);
    const revised = await records.reviseDraft(c("clin", "clinician"), draft.id, { content, version: 1 });
    expect(revised.complianceBlockers).toEqual([]);
    await expect(records.reviseDraft(c("clin", "clinician"), draft.id, { content, version: 1 })).rejects.toThrow("NOTE_VERSION_CONFLICT");
    await workspace.submitForReview(c("clin", "clinician"), draft.id);

    const cases = await records.listCases(c("clin", "clinician"));
    expect(cases).toEqual([expect.objectContaining({ id: client.id, clientLabel: "J.D. · MRN 1042", openNotes: 1 })]);
    expect(await records.listCases(c("x", "clinician", other))).toEqual([]);
    expect((await records.reviewQueue(c("sup", "supervisor"))).map(i => [i.note.id, i.clientLabel])).toEqual([[draft.id, "J.D. · MRN 1042"]]);
    expect(await records.reviewQueue(c("clin", "supervisor"))).toEqual([]); // author never sees own note
    await workspace.review(c("sup", "supervisor"), { noteId: draft.id, decision: "approve", note: "Meets standards." });
    expect((await records.listCases(c("clin", "clinician")))[0]!.openNotes).toBe(0);
    const audit = await pool!.query("SELECT action FROM nova_workspace_audit WHERE note_id=$1 ORDER BY occurred_at", [draft.id]);
    expect(audit.rows.map(r => r.action)).toEqual(["draft_created", "draft_revised", "submitted_for_review", "approved"]);
    expect(await records.getNote(c("x", "clinician", other), draft.id).catch(e => e.message)).toBe("NOTE_NOT_FOUND");

    const sid = "CA" + crypto.randomUUID().replace(/-/g, "");
    await pool!.query("INSERT INTO nova_carecall_calls (call_sid, tenant_id, from_number, to_number, call_status, received_at) VALUES ($1,$2,'+16025550100','+14433009205','ringing',now())", [sid, tenant]);
    await expect(records.completeCallback(c("x", "clinician", other), sid)).rejects.toThrow("CALL_NOT_FOUND");
    await records.completeCallback(c("clin", "clinician"), sid);
    await expect(records.completeCallback(c("clin", "clinician"), sid)).rejects.toThrow("ALREADY_COMPLETED");
    const calls = await records.listCalls(c("clin", "clinician"));
    expect(calls[0]).toEqual(expect.objectContaining({ callSid: sid, callbackCompletedBy: "clin" }));
    await expect(pool!.query("DELETE FROM nova_carecall_audit WHERE call_sid=$1", [sid])).rejects.toThrow("CARECALL_AUDIT_APPEND_ONLY");
  });
});
