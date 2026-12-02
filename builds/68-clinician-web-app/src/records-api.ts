import type { WorkspaceApiRequest, WorkspaceApiResponse, WorkspaceContextResolver } from "../../62-nova-durable-workspace/src/workspace-api";
import { WorkspaceError } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { ClinicalRecords } from "./clinical-records";

function mapError(e: unknown): WorkspaceApiResponse {
  const code = e instanceof WorkspaceError ? e.code : "INTERNAL_ERROR";
  const status = /AUTH_CONTEXT|HUMAN_ACTOR|POLICY_DENIED|SUPERVISOR_ROLE/.test(code) ? 403
    : /NOT_FOUND/.test(code) ? 404 : /CONFLICT|STATE_INVALID|ALREADY/.test(code) ? 409
    : /REQUIRED|INVALID/.test(code) ? 400 : 500;
  return { status, body: { error: code } };
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function id(v: string | undefined): string { const s = decodeURIComponent(v ?? ""); if (!UUID.test(s)) throw new WorkspaceError("ID_INVALID"); return s; }
function body(v: unknown): Record<string, unknown> { if (!v || typeof v !== "object" || Array.isArray(v)) throw new WorkspaceError("REQUEST_BODY_INVALID"); return v as Record<string, unknown>; }

/** /api/records/* — reads and edits used by the clinician web app. */
export class RecordsApi {
  constructor(private readonly resolveContext: WorkspaceContextResolver, private readonly records: ClinicalRecords) {}
  async handle(req: WorkspaceApiRequest): Promise<WorkspaceApiResponse> {
    try {
      const c = await this.resolveContext(req);
      if (!c) return { status: 401, body: { error: "AUTHENTICATION_REQUIRED" } };
      const p = req.path.replace(/\/+$/, ""); const m = req.method; let x: RegExpMatchArray | null;
      if (m === "GET" && p === "/api/records/me") return { status: 200, body: { item: this.records.me(c) } };
      if (m === "GET" && p === "/api/records/cases") return { status: 200, body: { items: await this.records.listCases(c) } };
      if (m === "POST" && p === "/api/records/cases") return { status: 201, body: { item: await this.records.createCase(c, body(req.body).clientLabel) } };
      if (m === "GET" && (x = p.match(/^\/api\/records\/cases\/([^/]+)\/notes$/))) return { status: 200, body: { items: await this.records.listNotes(c, id(x[1])) } };
      if (m === "GET" && (x = p.match(/^\/api\/records\/notes\/([^/]+)$/))) return { status: 200, body: { item: await this.records.getNote(c, id(x[1])) } };
      if (m === "POST" && (x = p.match(/^\/api\/records\/notes\/([^/]+)\/revise$/))) {
        const b = body(req.body); return { status: 200, body: { item: await this.records.reviseDraft(c, id(x[1]), { content: b.content, version: b.version }) } };
      }
      if (m === "GET" && p === "/api/records/review-queue") return { status: 200, body: { items: await this.records.reviewQueue(c) } };
      if (m === "GET" && p === "/api/records/calls") return { status: 200, body: { items: await this.records.listCalls(c) } };
      if (m === "POST" && (x = p.match(/^\/api\/records\/calls\/([^/]+)\/callback$/))) return { status: 200, body: { item: await this.records.completeCallback(c, decodeURIComponent(x[1]!)) } };
      return { status: 404, body: { error: "ROUTE_NOT_FOUND" } };
    } catch (e) { return mapError(e); }
  }
}
