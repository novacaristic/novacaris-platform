import { afterAll, describe, expect, it } from "vitest";
import { Pool } from "pg";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMigrations, RUNTIME_MIGRATIONS } from "../src/migrate";
import { PostgresCareCallStore } from "../../66-carecall-twilio-voice/src/postgres-carecall-store";

const databaseUrl = process.env.DATABASE_URL;
const pool = databaseUrl ? new Pool({ connectionString: databaseUrl, max: 2 }) : undefined;
afterAll(async () => { await pool?.end(); });

describe("Build 67 migrations + CareCall store on live PostgreSQL", () => {
  it.skipIf(!pool)("applies every runtime migration and is idempotent on re-run", async () => {
    await applyMigrations(pool!, process.cwd());
    const second = await applyMigrations(pool!, process.cwd());
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([...RUNTIME_MIGRATIONS]);
    const t = await pool!.query("SELECT to_regclass('nova_carecall_calls') AS a, to_regclass('nova_workspace_notes') AS b, to_regclass('nova_security.authorization_audit') AS c");
    expect(t.rows[0]).toEqual({ a: "nova_carecall_calls", b: "nova_workspace_notes", c: "nova_security.authorization_audit" });
  });
  it.skipIf(!pool)("refuses to continue when an applied migration file was edited", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nova-mig-"));
    const name = `edited_${Date.now()}.sql`;
    await writeFile(join(dir, name), "SELECT 1;");
    await applyMigrations(pool!, dir, [name]);
    await writeFile(join(dir, name), "SELECT 2;");
    await expect(applyMigrations(pool!, dir, [name])).rejects.toThrow("MIGRATION_CHANGED_AFTER_APPLY");
  });
  it.skipIf(!pool)("logs calls idempotently and attaches voicemail only within the tenant", async () => {
    await applyMigrations(pool!, process.cwd());
    const store = new PostgresCareCallStore(pool!);
    const callSid = "CA" + Date.now().toString(16).padStart(32, "0").slice(-32);
    const tenant = "67000000-0000-4000-8000-000000000001";
    const call = { tenantId: tenant, callSid, fromNumber: "+16025550100", toNumber: "+14433009205", callStatus: "ringing", receivedAt: new Date().toISOString() };
    await store.recordInboundCall(call);
    await store.recordInboundCall(call); // Twilio retry
    await store.recordVoicemail({ tenantId: "67000000-0000-4000-8000-0000000000ff", callSid, recordingSid: "RE" + "1".repeat(32), durationSeconds: 9, recordingStatus: "completed" });
    let r = await pool!.query("SELECT count(*)::int AS n, max(recording_sid) AS rec FROM nova_carecall_calls WHERE call_sid=$1", [callSid]);
    expect(r.rows[0]).toEqual({ n: 1, rec: null });
    await store.recordVoicemail({ tenantId: "", callSid, recordingSid: "RE" + "2".repeat(32), durationSeconds: 30, recordingStatus: "completed" });
    r = await pool!.query("SELECT recording_sid, recording_duration_seconds FROM nova_carecall_calls WHERE call_sid=$1", [callSid]);
    expect(r.rows[0]).toEqual({ recording_sid: "RE" + "2".repeat(32), recording_duration_seconds: 30 });
  });
});
