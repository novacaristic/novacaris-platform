import { resolve } from "node:path";
import type { RequestContext } from "../../../builds/44-shared-platform-foundation/src/contracts";
import { pathToFileURL } from "node:url";
import { Pool } from "pg";
import { RecoveryOperationsApi, type AuthenticatedContextResolver } from "../../../builds/54-nova-recovery-operations-dashboard-ui/src/recovery-operations-api";
import { RecoveryOperatorConsole } from "../../../builds/52-nova-recovery-operator-console/src/recovery-operator-console";
import { RecoveryEscalations } from "../../../builds/53-nova-recovery-operations-dashboard/src/recovery-escalations";
import { createRecoveryHttpServer } from "./recovery-http-server";
import { checkDatabaseReadiness, validateRuntimeConfiguration } from "../../../builds/56-nova-deployment-readiness/src/deployment-readiness";
import { ClientCaseWorkspace, type WorkspaceContext } from "../../../builds/61-nova-client-case-workspace/src/client-case-workspace";
import { PostgresWorkspaceStore } from "../../../builds/62-nova-durable-workspace/src/postgres-workspace-store";
import { WorkspaceApi } from "../../../builds/62-nova-durable-workspace/src/workspace-api";
import { databaseSslFromEnvironment, databaseUrlFromEnvironment } from "./database-config";
import { NovaClerkScribe } from "../../../builds/65-novaclerk-bedrock-scribe/src/scribe";
import { BedrockScribeModelClient } from "../../../builds/65-novaclerk-bedrock-scribe/src/bedrock-model-client";
import { ScribeApi } from "../../../builds/65-novaclerk-bedrock-scribe/src/scribe-api";
import { CareCallWebhooks, parseCareCallLines } from "../../../builds/66-carecall-twilio-voice/src/carecall";
import { PostgresCareCallStore } from "../../../builds/66-carecall-twilio-voice/src/postgres-carecall-store";
import { ClinicalRecords } from "../../../builds/68-clinician-web-app/src/clinical-records";
import { PostgresClinicalRecordsStore } from "../../../builds/68-clinician-web-app/src/postgres-clinical-records-store";
import { RecordsApi } from "../../../builds/68-clinician-web-app/src/records-api";
import { Billing } from "../../../builds/69-billing-claims/src/billing";
import { PostgresBillingStore } from "../../../builds/69-billing-claims/src/postgres-billing-store";
import { BillingApi } from "../../../builds/69-billing-claims/src/billing-api";

interface HostSecurityAdapter {
  resolveContext: AuthenticatedContextResolver;
  authorize: (context: RequestContext, action: string) => Promise<boolean>;
  resolveWorkspaceContext?: (request: {method:string;path:string;body?:unknown;headers?:Record<string,string|undefined>}) => Promise<WorkspaceContext | null>;
}
function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`STARTUP_BLOCKED_MISSING_${name}`);
  return value;
}
async function main(): Promise<void> {
  const derivedUrl = databaseUrlFromEnvironment(process.env);
  if (derivedUrl) process.env.DATABASE_URL = derivedUrl; // the security adapter's audit pool reads DATABASE_URL too
  const databaseUrl = requiredEnv("DATABASE_URL");
  const securityModulePath = requiredEnv("NOVA_SECURITY_ADAPTER_MODULE");
  const allowedOrigin = requiredEnv("NOVA_ALLOWED_ORIGIN");
  const config = validateRuntimeConfiguration({ databaseUrl, securityAdapterModule: securityModulePath, allowedOrigin, port: process.env.PORT, dbPoolMax: process.env.DB_POOL_MAX });
  if (!config.ready) throw new Error(`STARTUP_BLOCKED_CONFIGURATION:${config.blockers.join(",")}`);
  const port = Number(process.env.PORT ?? "8080");
  const securityUrl = pathToFileURL(resolve(securityModulePath)).href;
  const security = await import(securityUrl) as Partial<HostSecurityAdapter>;
  if (typeof security.resolveContext !== "function" || typeof security.authorize !== "function") {
    throw new Error("STARTUP_BLOCKED_SECURITY_ADAPTER_CONTRACT");
  }
  const pool = new Pool({ connectionString: databaseUrl, max: Number(process.env.DB_POOL_MAX ?? "10"), connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000, ssl: databaseSslFromEnvironment(process.env) });
  pool.on("error", error => process.stderr.write(`postgres_pool_error: ${error.message}\n`));
  const authorize = security.authorize as HostSecurityAdapter["authorize"];
  const operators = new RecoveryOperatorConsole(pool, (context, action) => authorize(context, action));
  const escalations = new RecoveryEscalations(pool, (context, action) => authorize(context, action));
  const api = new RecoveryOperationsApi(security.resolveContext as AuthenticatedContextResolver, operators, escalations);
  const readiness = { check: () => checkDatabaseReadiness(async () => { await pool.query("SELECT 1"); }) };
  let workspaceApi: WorkspaceApi | undefined;
  let scribeApi: ScribeApi | undefined;
  let recordsApi: RecordsApi | undefined;
  let billingApi: BillingApi | undefined;
  if (typeof security.resolveWorkspaceContext === "function") {
    const workspaceStore = new PostgresWorkspaceStore(pool);
    const policy = (context: WorkspaceContext, action: string) => authorize(context as unknown as RequestContext, action);
    const workspace = new ClientCaseWorkspace(workspaceStore, policy);
    workspaceApi = new WorkspaceApi(security.resolveWorkspaceContext, workspace, (tenantId, noteId) => workspaceStore.listAudit(tenantId, noteId));
    recordsApi = new RecordsApi(security.resolveWorkspaceContext, new ClinicalRecords(new PostgresClinicalRecordsStore(pool), policy));
    billingApi = new BillingApi(security.resolveWorkspaceContext, new Billing(new PostgresBillingStore(pool), policy));
    // NovaClerk scribe is enabled only when a Bedrock model is configured.
    const modelId = process.env.NOVA_BEDROCK_MODEL_ID?.trim();
    if (modelId) {
      const model = new BedrockScribeModelClient({ modelId, region: requiredEnv("AWS_REGION") });
      scribeApi = new ScribeApi(security.resolveWorkspaceContext, new NovaClerkScribe(model, workspace, policy));
    }
  }
  // CareCall is enabled only when a Twilio auth token is configured.
  const twilioToken = process.env.TWILIO_AUTH_TOKEN?.trim();
  const webhooks = twilioToken ? new CareCallWebhooks({
    authToken: twilioToken,
    publicBaseUrl: requiredEnv("NOVA_PUBLIC_BASE_URL"),
    lines: parseCareCallLines(process.env.NOVA_CARECALL_LINES),
    store: new PostgresCareCallStore(pool),
  }) : undefined;
  // Clinician web app at "/" when Cognito managed login is configured (domain like https://novacaris-xyz.auth.us-east-1.amazoncognito.com).
  const cognitoDomain = process.env.NOVA_COGNITO_DOMAIN?.trim();
  if (cognitoDomain && !/^https:\/\/[a-z0-9.-]+$/i.test(cognitoDomain)) throw new Error("STARTUP_BLOCKED_NOVA_COGNITO_DOMAIN_INVALID");
  const appUiPath = cognitoDomain ? resolve(process.cwd(), "builds/68-clinician-web-app/ui/index.html") : undefined;
  const publicConfig = cognitoDomain ? { cognitoDomain, clientId: requiredEnv("COGNITO_CLIENT_ID"), redirectUri: allowedOrigin + "/", scribeEnabled: String(Boolean(scribeApi)) } : undefined;
  const server = createRecoveryHttpServer({ api, workspaceApi, scribeApi, recordsApi, billingApi, webhooks, readiness, allowedOrigin, appUiPath, publicConfig, extraConnectSrc: cognitoDomain ? [cognitoDomain] : [] });
  process.stdout.write(`nova_runtime_features scribe=${Boolean(scribeApi)} carecall=${Boolean(webhooks)}\n`);
  server.listen(port, process.env.HOST ?? "0.0.0.0", () => process.stdout.write(`nova_recovery_runtime_listening port=${port}\n`));
  const shutdown = (signal: string) => {
    process.stdout.write(`nova_recovery_runtime_shutdown signal=${signal}\n`);
    server.close(() => { void pool.end().finally(() => process.exit(0)); });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
main().catch(error => {
  process.stderr.write(`nova_recovery_runtime_startup_blocked: ${error instanceof Error ? error.message : "unknown error"}\n`);
  process.exitCode = 1;
});
