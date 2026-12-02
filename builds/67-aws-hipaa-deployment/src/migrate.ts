// Build 67 — ordered, checksummed schema migrations for the runtime.
// Run ONCE per release as a one-off ECS task (never on app startup):
//   npx tsx builds/67-aws-hipaa-deployment/src/migrate.ts
// Each file runs in its own transaction and is recorded with its SHA-256. If an already-applied
// file has changed, the run stops instead of silently diverging.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Pool } from "pg";
import { databaseSslFromEnvironment, databaseUrlFromEnvironment } from "../../55-nova-secure-runtime/src/database-config";

export const RUNTIME_MIGRATIONS = [
  "builds/46-first-integration-pilot/sql/build_46_durable_execution.sql",
  "builds/50-nova-reconciliation-recovery-control/sql/build_50_reconciliation_control.sql",
  "builds/51-nova-governed-recovery-execution/sql/build_51_governed_recovery_execution.sql",
  "builds/52-nova-recovery-operator-console/sql/build_52_recovery_operator_console.sql",
  "builds/53-nova-recovery-operations-dashboard/sql/build_53_recovery_escalations.sql",
  "builds/62-nova-durable-workspace/sql/build_62_workspace.sql",
  "builds/64-cognito-security-adapter/sql/security-audit.sql",
  "builds/66-carecall-twilio-voice/sql/build_66_carecall.sql",
  "builds/68-clinician-web-app/sql/build_68_clinical_records.sql",
  "builds/69-billing-claims/sql/build_69_billing.sql",
] as const;

interface Queryable { query(sql: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>; }
interface ConnectablePool extends Queryable { connect(): Promise<Queryable & { release(): void }>; }

export async function applyMigrations(pool: ConnectablePool, root: string, files: readonly string[] = RUNTIME_MIGRATIONS, log: (line: string) => void = () => {}): Promise<{ applied: string[]; skipped: string[] }> {
  await pool.query(`CREATE TABLE IF NOT EXISTS nova_schema_migrations (
    file text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`);
  const applied: string[] = []; const skipped: string[] = [];
  for (const file of files) {
    const sql = await readFile(resolve(root, file), "utf8");
    const sha = createHash("sha256").update(sql).digest("hex");
    const existing = await pool.query("SELECT sha256 FROM nova_schema_migrations WHERE file = $1", [file]);
    if (existing.rows[0]) {
      if (existing.rows[0].sha256 !== sha) throw new Error(`MIGRATION_CHANGED_AFTER_APPLY:${file}`);
      skipped.push(file); log(`skip ${file}`); continue;
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO nova_schema_migrations (file, sha256) VALUES ($1, $2)", [file, sha]);
      await client.query("COMMIT");
      applied.push(file); log(`applied ${file}`);
    } catch (error) {
      try { await client.query("ROLLBACK"); } catch { /* ignore */ }
      throw new Error(`MIGRATION_FAILED:${file}:${error instanceof Error ? error.message : "unknown"}`);
    } finally { client.release(); }
  }
  return { applied, skipped };
}

async function main(): Promise<void> {
  const url = databaseUrlFromEnvironment(process.env);
  if (!url) throw new Error("MIGRATION_BLOCKED_MISSING_DATABASE_CONFIGURATION");
  const pool = new Pool({ connectionString: url, max: 1, ssl: databaseSslFromEnvironment(process.env) });
  try {
    const result = await applyMigrations(pool, process.cwd(), RUNTIME_MIGRATIONS, line => process.stdout.write(line + "\n"));
    process.stdout.write(`migrations_complete applied=${result.applied.length} skipped=${result.skipped.length}\n`);
  } finally { await pool.end(); }
}
if (process.argv[1] && /migrate\.ts$/.test(process.argv[1])) {
  main().catch(error => { process.stderr.write(`migrations_failed: ${error instanceof Error ? error.message : "unknown"}\n`); process.exitCode = 1; });
}
