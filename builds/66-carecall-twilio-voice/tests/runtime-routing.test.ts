import { afterEach, describe, expect, it, vi } from "vitest";
import type { Server } from "node:http";
import { once } from "node:events";
import { RecoveryOperationsApi } from "../../54-nova-recovery-operations-dashboard-ui/src/recovery-operations-api";
import { createRecoveryHttpServer } from "../../55-nova-secure-runtime/src/recovery-http-server";
import { databaseUrlFromEnvironment } from "../../55-nova-secure-runtime/src/database-config";
import { CareCallWebhooks, twilioSignature, type CareCallStore } from "../src/carecall";

const token = "routing_token";
const publicBase = "https://app.novacaris.example";
const callSid = "CA" + "c".repeat(32);

describe("Runtime routing for CareCall webhooks and scribe", () => {
  let server: Server | undefined;
  afterEach(async () => { if (server?.listening) { server.close(); await once(server, "close"); } server = undefined; });
  async function start(scribeHandle = vi.fn(async () => ({ status: 201, body: { ok: true } }))) {
    const store: CareCallStore = { recordInboundCall: vi.fn(async () => {}), recordVoicemail: vi.fn(async () => {}) };
    const webhooks = new CareCallWebhooks({ authToken: token, publicBaseUrl: publicBase, store,
      lines: { "+14433009205": { tenantId: "66000000-0000-4000-8000-000000000001", agencyName: "Absolut Caritas Homes" } } });
    const api = new RecoveryOperationsApi(async () => null, {} as never, {} as never);
    server = createRecoveryHttpServer({ api, webhooks, scribeApi: { handle: scribeHandle }, uiPath: "/nope", allowedOrigin: "https://app.novacaris.example" });
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const a = server.address(); if (!a || typeof a === "string") throw new Error("NO_ADDRESS");
    return { base: `http://127.0.0.1:${a.port}`, store, scribeHandle };
  }
  it("accepts a correctly signed Twilio form POST without a browser Origin header", async () => {
    const { base, store } = await start();
    const params = { CallSid: callSid, From: "+16025550100", To: "+14433009205" };
    const r = await fetch(base + "/webhooks/twilio/voice", { method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-twilio-signature": twilioSignature(token, publicBase + "/webhooks/twilio/voice", params) },
      body: new URLSearchParams(params).toString() });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toMatch(/xml/);
    expect(store.recordInboundCall).toHaveBeenCalledOnce();
  });
  it("rejects unsigned webhook posts and non-form bodies", async () => {
    const { base } = await start();
    const unsigned = await fetch(base + "/webhooks/twilio/voice", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "CallSid=" + callSid });
    expect(unsigned.status).toBe(403);
    const json = await fetch(base + "/webhooks/twilio/voice", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(json.status).toBe(415);
  });
  it("routes /api/scribe to the scribe API but still enforces Origin on browser POSTs", async () => {
    const { base, scribeHandle } = await start();
    const noOrigin = await fetch(base + "/api/scribe/drafts", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(noOrigin.status).toBe(403);
    expect(scribeHandle).not.toHaveBeenCalled();
    const ok = await fetch(base + "/api/scribe/drafts", { method: "POST", headers: { "content-type": "application/json", origin: "https://app.novacaris.example" }, body: "{}" });
    expect(ok.status).toBe(201);
  });
  it("builds DATABASE_URL from RDS secret parts and URL-encodes the password", () => {
    expect(databaseUrlFromEnvironment({ DB_HOST: "db.internal", DB_NAME: "novacaris", DB_USERNAME: "nova_app", DB_PASSWORD: "p@ss/w:rd" }))
      .toBe("postgresql://nova_app:p%40ss%2Fw%3Ard@db.internal:5432/novacaris");
    expect(databaseUrlFromEnvironment({ DATABASE_URL: "postgresql://x/y", DB_HOST: "ignored" })).toBe("postgresql://x/y");
    expect(databaseUrlFromEnvironment({ DB_HOST: "db" })).toBeUndefined();
  });
});
