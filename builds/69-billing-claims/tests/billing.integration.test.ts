import { afterAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { applyMigrations } from "../../67-aws-hipaa-deployment/src/migrate";
import { ClientCaseWorkspace, type WorkspaceContext } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { PostgresWorkspaceStore } from "../../62-nova-durable-workspace/src/postgres-workspace-store";
import { ClinicalRecords } from "../../68-clinician-web-app/src/clinical-records";
import { PostgresClinicalRecordsStore } from "../../68-clinician-web-app/src/postgres-clinical-records-store";
import { Billing } from "../src/billing";
import { PostgresBillingStore } from "../src/postgres-billing-store";
import { profile, settings } from "./fixtures";

const databaseUrl = process.env.DATABASE_URL;
const pool = databaseUrl ? new Pool({ connectionString: databaseUrl, max: 3 }) : undefined;
afterAll(async () => { await pool?.end(); });
const content = { situation: "Resident requested support with anxiety.", intervention: "Staff practiced breathing skills for 25 minutes.", response: "Resident reported feeling calmer.", plan: "Repeat skill practice tomorrow." };

describe("Build 69 billing on live PostgreSQL", () => {
  it.skipIf(!pool)("sign-to-bill, duplicate guard, checks, batch with 837P, paid/denied, tenant isolation, audit", async () => {
    await applyMigrations(pool!, process.cwd());
    const tenant = crypto.randomUUID(), other = crypto.randomUUID();
    const c = (ref: string, role: WorkspaceContext["actor"]["role"], t = tenant): WorkspaceContext => ({ tenantId: t, actor: { type: "user", reference: ref, role }, authorizationDecisionReference: "d" });
    const allow = async () => true;
    const now = () => new Date("2026-12-02T15:00:00Z");
    const records = new ClinicalRecords(new PostgresClinicalRecordsStore(pool!), allow);
    const ws = new ClientCaseWorkspace(new PostgresWorkspaceStore(pool!), allow);
    const billing = new Billing(new PostgresBillingStore(pool!), allow, now);
    const owner = c("owner", "owner");

    const client = await records.createCase(c("sup", "supervisor"), "J.D. · MRN 2001");
    const note = await ws.createDraft(c("clin", "clinician"), { caseId: client.id, content, source: "human" });
    const svc = await billing.saveService(owner, { code: "h2014", modifiers: "HN", description: "Skills training and development, per 15 min", unitMinutes: 15, rate: 21.25 });
    const claimInput = { noteId: note.id, serviceId: svc.id, serviceDate: "2026-11-30", minutes: 25, diagnosisCodes: "F41.1", placeOfService: "11" };

    await expect(billing.createClaim(owner, claimInput)).rejects.toThrow("NOTE_NOT_APPROVED"); // sign-to-bill
    await ws.submitForReview(c("clin", "clinician"), note.id);
    await ws.review(c("sup", "supervisor"), { noteId: note.id, decision: "approve", note: "Meets standards." });
    const claim = await billing.createClaim(owner, claimInput);
    expect(claim).toEqual(expect.objectContaining({ units: 2, chargeCents: 4250, serviceCode: "H2014-HN", status: "ready", clientLabel: "J.D. · MRN 2001" }));
    expect(claim.checks).toEqual(["Agency billing settings are incomplete", "Client billing info is incomplete"]);
    await expect(billing.createClaim(owner, claimInput)).rejects.toThrow("NOTE_ALREADY_BILLED");
    await expect(billing.createBatch(owner)).rejects.toThrow("BILLING_SETTINGS_INCOMPLETE");

    await billing.saveSettings(owner, settings);
    await expect(billing.createBatch(owner)).rejects.toThrow("NO_CLAIMS_READY"); // profile still missing
    await billing.saveProfile(owner, client.id, profile);
    expect((await billing.listClaims(owner, "ready"))[0]!.checks).toEqual([]);
    expect(await billing.listClaims(c("x", "owner", other))).toEqual([]);

    const { batch, skipped } = await billing.createBatch(owner);
    expect(batch).toEqual(expect.objectContaining({ controlNumber: 1, claimCount: 1, totalCents: 4250 })); expect(skipped).toBe(0);
    const file = await billing.getBatchFile(owner, batch.id);
    expect(file).toContain("SV1*HC:H2014:HN*42.50*UN*2***1");
    expect(file).toContain("NM1*IL*1*DOE*JANE****MI*A12345678");
    await expect(billing.getBatchFile(c("x", "owner", other), batch.id)).rejects.toThrow("BATCH_NOT_FOUND");
    await expect(billing.voidClaim(owner, claim.id)).rejects.toThrow("CLAIM_NOT_READY");

    await billing.recordOutcome(owner, claim.id, { outcome: "paid", paidAmount: "40.00" });
    const paid = (await billing.listClaims(owner, "paid"))[0]!;
    expect(paid.paidCents).toBe(4000);
    await expect(billing.recordOutcome(owner, claim.id, { outcome: "denied", reason: "CO-16" })).rejects.toThrow("CLAIM_NOT_BATCHED");

    const audit = await pool!.query("SELECT action FROM nova_billing_audit WHERE tenant_id=$1 ORDER BY occurred_at", [tenant]);
    expect(audit.rows.map(r => r.action)).toEqual(["service_saved", "claim_created", "settings_saved", "profile_saved", "batch_created", "claim_paid"]);
    await expect(pool!.query("DELETE FROM nova_billing_audit WHERE tenant_id=$1", [tenant])).rejects.toThrow("BILLING_AUDIT_APPEND_ONLY");
  });
});
