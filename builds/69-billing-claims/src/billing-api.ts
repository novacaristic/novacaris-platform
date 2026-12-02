import type { WorkspaceApiRequest, WorkspaceApiResponse, WorkspaceContextResolver } from "../../62-nova-durable-workspace/src/workspace-api";
import { WorkspaceError } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { Billing, type ClaimStatus } from "./billing";

function mapError(e: unknown): WorkspaceApiResponse {
  const code = e instanceof WorkspaceError ? e.code : e instanceof Error && /CONFLICT/.test(e.message) ? "BATCH_CLAIMS_CHANGED_CONFLICT" : "INTERNAL_ERROR";
  const status = /AUTH_CONTEXT|HUMAN_ACTOR|POLICY_DENIED/.test(code) ? 403 : /NOT_FOUND/.test(code) ? 404
    : /CONFLICT|STATE_INVALID|ALREADY/.test(code) ? 409 : /REQUIRED|INVALID|INCOMPLETE/.test(code) ? 400 : 500;
  return { status, body: { error: code } };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const id = (v?: string) => { const s = decodeURIComponent(v ?? ""); if (!UUID.test(s)) throw new WorkspaceError("ID_INVALID"); return s; };
const STATUSES = new Set(["ready", "batched", "paid", "denied", "void"]);

/** /api/billing/* */
export class BillingApi {
  constructor(private readonly resolveContext: WorkspaceContextResolver, private readonly billing: Billing) {}
  async handle(req: WorkspaceApiRequest & { query?: Record<string, string> }): Promise<WorkspaceApiResponse> {
    try {
      const c = await this.resolveContext(req);
      if (!c) return { status: 401, body: { error: "AUTHENTICATION_REQUIRED" } };
      const p = req.path.replace(/\/+$/, ""), m = req.method; let x: RegExpMatchArray | null;
      if (m === "GET" && p === "/api/billing/settings") return { status: 200, body: { item: await this.billing.getSettings(c) } };
      if (m === "POST" && p === "/api/billing/settings") return { status: 200, body: { item: await this.billing.saveSettings(c, req.body) } };
      if (m === "GET" && p === "/api/billing/services") return { status: 200, body: { items: await this.billing.listServices(c) } };
      if (m === "POST" && p === "/api/billing/services") return { status: 200, body: { item: await this.billing.saveService(c, req.body) } };
      if ((x = p.match(/^\/api\/billing\/profiles\/([^/]+)$/))) {
        if (m === "GET") return { status: 200, body: { item: await this.billing.getProfile(c, id(x[1])) } };
        if (m === "POST") return { status: 200, body: { item: await this.billing.saveProfile(c, id(x[1]), req.body) } };
      }
      if (m === "GET" && p === "/api/billing/claims") {
        const s = req.query?.status; if (s && !STATUSES.has(s)) throw new WorkspaceError("STATUS_INVALID");
        return { status: 200, body: { items: await this.billing.listClaims(c, s as ClaimStatus | undefined) } };
      }
      if (m === "POST" && p === "/api/billing/claims") return { status: 201, body: { item: await this.billing.createClaim(c, req.body) } };
      if (m === "POST" && (x = p.match(/^\/api\/billing\/claims\/([^/]+)\/void$/))) { await this.billing.voidClaim(c, id(x[1])); return { status: 200, body: { ok: true } }; }
      if (m === "POST" && (x = p.match(/^\/api\/billing\/claims\/([^/]+)\/outcome$/))) { await this.billing.recordOutcome(c, id(x[1]), req.body); return { status: 200, body: { ok: true } }; }
      if (m === "GET" && p === "/api/billing/batches") return { status: 200, body: { items: await this.billing.listBatches(c) } };
      if (m === "POST" && p === "/api/billing/batches") return { status: 201, body: { item: await this.billing.createBatch(c) } };
      if (m === "GET" && (x = p.match(/^\/api\/billing\/batches\/([^/]+)\/837p$/))) return { status: 200, body: { file: await this.billing.getBatchFile(c, id(x[1])) } };
      return { status: 404, body: { error: "ROUTE_NOT_FOUND" } };
    } catch (e) { return mapError(e); }
  }
}
