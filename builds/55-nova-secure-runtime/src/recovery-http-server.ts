import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ApiRequest, ApiResponse } from "../../../builds/54-nova-recovery-operations-dashboard-ui/src/recovery-operations-api";
import { RecoveryOperationsApi } from "../../../builds/54-nova-recovery-operations-dashboard-ui/src/recovery-operations-api";
import type { DependencyReadiness } from "../../../builds/56-nova-deployment-readiness/src/deployment-readiness";

const MAX_BODY_BYTES = 64 * 1024;
export interface RecoveryRuntimeOptions {
  api: RecoveryOperationsApi;
  workspaceApi?: { handle(request: ApiRequest): Promise<ApiResponse> };
  scribeApi?: { handle(request: ApiRequest): Promise<ApiResponse> };
  recordsApi?: { handle(request: ApiRequest): Promise<ApiResponse> };
  billingApi?: { handle(request: ApiRequest): Promise<ApiResponse> };
  /** Clinician web app served at "/" (the recovery dashboard then moves to "/ops"). */
  appUiPath?: string;
  /** Non-secret values the browser app needs (e.g. Cognito domain and client ID), served at /config.json. */
  publicConfig?: Record<string, string>;
  /** Extra origins the page may call directly (e.g. the Cognito token endpoint). */
  extraConnectSrc?: string[];
  /** Signed third-party webhooks (e.g. Twilio). Bypass the browser Origin check; the handler MUST verify signatures. */
  webhooks?: { handle(request: { method: string; path: string; rawBody: string; headers: Record<string, string | undefined> }): Promise<{ status: number; body: string; contentType: string }> };
  uiPath?: string;
  allowedOrigin?: string;
  serviceName?: string;
  readiness?: { check(): Promise<DependencyReadiness> };
}
const DEFAULT_CSP = cspWith([]);
function cspWith(extraConnect: string[]): string {
  const connect = ["'self'", ...extraConnect.filter(o => /^https:\/\/[a-z0-9.-]+$/i.test(o))].join(" ");
  return `default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src ${connect}; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`;
}
function send(response: ServerResponse, status: number, body: unknown, contentType = "application/json; charset=utf-8", csp = DEFAULT_CSP): void {
  response.statusCode = status;
  response.setHeader("Content-Type", contentType);
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  response.setHeader("Referrer-Policy", "no-referrer");
  response.setHeader("Content-Security-Policy", csp);
  if (contentType.startsWith("text/html")) response.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
  response.end(typeof body === "string" ? body : JSON.stringify(body));
}
const MAX_WEBHOOK_BYTES = 16 * 1024;
function readRawBody(request: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolveBody, reject) => {
    let raw = "";
    let bytes = 0;
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk, "utf8");
      if (bytes > limit) { reject(Object.assign(new Error("REQUEST_BODY_TOO_LARGE"), { statusCode: 413 })); request.destroy(); return; }
      raw += chunk;
    });
    request.on("end", () => resolveBody(raw));
    request.on("error", reject);
  });
}
function readBody(request: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    let raw = "";
    let bytes = 0;
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk, "utf8");
      if (bytes > MAX_BODY_BYTES) {
        reject(Object.assign(new Error("REQUEST_BODY_TOO_LARGE"), { statusCode: 413 }));
        request.destroy();
        return;
      }
      raw += chunk;
    });
    request.on("end", () => {
      if (!raw) return resolveBody(undefined);
      try { resolveBody(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error("REQUEST_JSON_INVALID"), { statusCode: 400 })); }
    });
    request.on("error", reject);
  });
}
export function createRecoveryHttpServer(options: RecoveryRuntimeOptions): Server {
  const uiPath = options.uiPath ?? resolve(process.cwd(), "builds/54-nova-recovery-operations-dashboard-ui/ui/index.html");
  const serviceName = options.serviceName ?? "nova-recovery-operations";
  const appCsp = cspWith(options.extraConnectSrc ?? []);
  return createServer(async (request, response) => {
    try {
      const method = (request.method ?? "GET").toUpperCase();
      const host = request.headers.host;
      const url = new URL(request.url ?? "/", `http://${host || "localhost"}`);
      if (method === "GET" && url.pathname === "/healthz") {
        send(response, 200, { service: serviceName, status: "healthy", checkedAt: new Date().toISOString() });
        return;
      }
      if (method === "GET" && url.pathname === "/readyz") {
        if (!options.readiness) { send(response, 503, { service: serviceName, status: "not_ready", reason: "READINESS_CHECK_NOT_CONFIGURED", checkedAt: new Date().toISOString() }); return; }
        const result = await options.readiness.check();
        send(response, result.status === "ready" ? 200 : 503, { service: serviceName, ...result });
        return;
      }
      if (method === "GET" && options.appUiPath && (url.pathname === "/" || url.pathname === "/index.html")) {
        send(response, 200, await readFile(options.appUiPath, "utf8"), "text/html; charset=utf-8", appCsp);
        return;
      }
      if (method === "GET" && options.appUiPath && url.pathname === "/config.json") {
        send(response, 200, options.publicConfig ?? {});
        return;
      }
      const opsPaths = options.appUiPath ? ["/ops"] : ["/", "/index.html"];
      if (method === "GET" && opsPaths.includes(url.pathname)) {
        const html = await readFile(uiPath, "utf8");
        send(response, 200, html, "text/html; charset=utf-8");
        return;
      }
      if (url.pathname.startsWith("/webhooks/") && options.webhooks) {
        if (method !== "POST") { response.setHeader("Allow", "POST"); send(response, 405, { error: "METHOD_NOT_ALLOWED" }); return; }
        if (!(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded")) { send(response, 415, { error: "FORM_CONTENT_TYPE_REQUIRED" }); return; }
        const rawBody = await readRawBody(request, MAX_WEBHOOK_BYTES);
        const headers = Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(",") : value]));
        const result = await options.webhooks.handle({ method, path: url.pathname, rawBody, headers });
        send(response, result.status, result.body, result.contentType);
        return;
      }
      if (!url.pathname.startsWith("/api/")) { send(response, 404, { error: "ROUTE_NOT_FOUND" }); return; }
      if (!["GET", "POST"].includes(method)) {
        response.setHeader("Allow", "GET, POST");
        send(response, 405, { error: "METHOD_NOT_ALLOWED" });
        return;
      }
      if (method === "POST") {
        const origin = request.headers.origin;
        if (!origin) { send(response, 403, { error: "ORIGIN_REQUIRED" }); return; }
        const expected = options.allowedOrigin ?? `http://${host}`;
        if (origin !== expected) { send(response, 403, { error: "ORIGIN_NOT_ALLOWED" }); return; }
        if (!(request.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
          send(response, 415, { error: "JSON_CONTENT_TYPE_REQUIRED" }); return;
        }
      }
      const body = method === "POST" ? await readBody(request) : undefined;
      const query: Record<string, string> = {};
      url.searchParams.forEach((value, key) => { query[key] = value; });
      const apiRequest: ApiRequest = { method, path: url.pathname, query, body, headers: Object.fromEntries(Object.entries(request.headers).map(([key, value]) => [key, Array.isArray(value) ? value.join(",") : value])) };
      const result: ApiResponse = url.pathname.startsWith("/api/workspace") && options.workspaceApi
        ? await options.workspaceApi.handle(apiRequest)
        : url.pathname.startsWith("/api/scribe") && options.scribeApi
          ? await options.scribeApi.handle(apiRequest)
          : url.pathname.startsWith("/api/records") && options.recordsApi
            ? await options.recordsApi.handle(apiRequest)
            : url.pathname.startsWith("/api/billing") && options.billingApi
              ? await options.billingApi.handle(apiRequest)
              : await options.api.handle(apiRequest);
      send(response, result.status, result.body);
    } catch (error) {
      const statusCode = typeof error === "object" && error !== null && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : 500;
      send(response, statusCode, { error: statusCode === 500 ? "INTERNAL_SERVER_ERROR" : (error instanceof Error ? error.message : "REQUEST_FAILED") });
    }
  });
}
