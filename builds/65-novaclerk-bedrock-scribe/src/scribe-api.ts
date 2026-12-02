import type { WorkspaceContextResolver, WorkspaceApiRequest, WorkspaceApiResponse } from "../../62-nova-durable-workspace/src/workspace-api";
import { WorkspaceError } from "../../61-nova-client-case-workspace/src/client-case-workspace";
import { NovaClerkScribe } from "./scribe";

function errorResponse(e: unknown): WorkspaceApiResponse {
  const code = e instanceof WorkspaceError ? e.code : "SCRIBE_UNAVAILABLE";
  const status = /AUTH_CONTEXT|HUMAN_ACTOR|POLICY_DENIED/.test(code) ? 403
    : /NOT_FOUND/.test(code) ? 404
    : /NOT_ACTIVE/.test(code) ? 409
    : /OUTPUT_INVALID/.test(code) ? 502
    : /REQUIRED|INVALID|INCOMPLETE/.test(code) ? 400 : 503;
  // Never echo model output or observations in errors — they may contain PHI.
  return { status, body: { error: code } };
}

/** POST /api/scribe/drafts  { caseId, observations } → 201 { item, sectionsNeedingStaff } */
export class ScribeApi {
  constructor(private readonly resolveContext: WorkspaceContextResolver, private readonly scribe: NovaClerkScribe) {}
  async handle(req: WorkspaceApiRequest): Promise<WorkspaceApiResponse> {
    try {
      const context = await this.resolveContext(req);
      if (!context) return { status: 401, body: { error: "AUTHENTICATION_REQUIRED" } };
      const path = req.path.replace(/\/+$/, "");
      if (req.method !== "POST" || path !== "/api/scribe/drafts") return { status: 404, body: { error: "ROUTE_NOT_FOUND" } };
      const body = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new WorkspaceError("REQUEST_BODY_INVALID");
      const { caseId, observations } = body as Record<string, unknown>;
      if (typeof caseId !== "string" || !caseId.trim()) throw new WorkspaceError("FIELD_REQUIRED:caseId");
      if (typeof observations !== "string") throw new WorkspaceError("OBSERVATIONS_REQUIRED");
      const result = await this.scribe.draftFromObservations(context, { caseId: caseId.trim(), observations });
      return { status: 201, body: { item: result.note, sectionsNeedingStaff: result.sectionsNeedingStaff } };
    } catch (e) { return errorResponse(e); }
  }
}
