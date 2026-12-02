import { describe, expect, it, vi } from "vitest";
import { CareCallWebhooks, parseCareCallLines, twilioSignature, type CareCallStore } from "../src/carecall";

const token = "test_auth_token_value";
const base = "https://app.novacaris.example";
const tenantId = "66000000-0000-4000-8000-000000000001";
const callSid = "CA" + "a".repeat(32);
const recordingSid = "RE" + "b".repeat(32);
const lines = { "+14433009205": { tenantId, agencyName: "Absolut Caritas Homes" } };

function setup() {
  const store: CareCallStore = { recordInboundCall: vi.fn(async () => {}), recordVoicemail: vi.fn(async () => {}) };
  const hooks = new CareCallWebhooks({ authToken: token, publicBaseUrl: base, lines, store, now: () => new Date("2026-12-02T20:00:00Z") });
  return { store, hooks };
}
function signed(path: string, params: Record<string, string>, sig?: string) {
  return { method: "POST", path, rawBody: new URLSearchParams(params).toString(), headers: { "x-twilio-signature": sig ?? twilioSignature(token, base + path, params) } };
}

describe("CareCall Twilio webhooks", () => {
  it("matches Twilio's documented signature example", () => {
    // Twilio's documented example; expected value cross-checked with twilio@5 getExpectedTwilioSignature.
    const sig = twilioSignature("12345", "https://mycompany.com/myapp.php?foo=1&bar=2",
      { CallSid: "CA1234567890ABCDE", Caller: "+12349013030", Digits: "1234", From: "+12349013030", To: "+18005551212" });
    expect(sig).toBe("0/KCTR6DLpKmkAf8muzZqo1nDgQ=");
  });
  it("rejects unsigned or tampered requests and stores nothing", async () => {
    const { hooks, store } = setup();
    const params = { CallSid: callSid, From: "+16025550100", To: "+14433009205", CallStatus: "ringing" };
    expect((await hooks.handle(signed("/webhooks/twilio/voice", params, "bogus"))).status).toBe(403);
    const tampered = signed("/webhooks/twilio/voice", params);
    tampered.rawBody = new URLSearchParams({ ...params, From: "+19995550000" }).toString();
    expect((await hooks.handle(tampered)).status).toBe(403);
    expect(store.recordInboundCall).not.toHaveBeenCalled();
  });
  it("answers a known line with crisis guidance first, logs the call, and records voicemail", async () => {
    const { hooks, store } = setup();
    const r = await hooks.handle(signed("/webhooks/twilio/voice", { CallSid: callSid, From: "+16025550100", To: "+14433009205", CallStatus: "ringing" }));
    expect(r.status).toBe(200);
    expect(r.contentType).toMatch(/xml/);
    expect(r.body.indexOf("9 1 1")).toBeLessThan(r.body.indexOf("<Record"));
    expect(r.body).toContain("9 8 8");
    expect(r.body).toContain("Absolut Caritas Homes");
    expect(r.body).toContain(`recordingStatusCallback="${base}/webhooks/twilio/recording"`);
    expect(r.body).not.toMatch(/transcribe/i);
    expect(store.recordInboundCall).toHaveBeenCalledWith(expect.objectContaining({ tenantId, callSid, fromNumber: "+16025550100" }));
  });
  it("unknown numbers still hear crisis guidance but nothing is stored", async () => {
    const { hooks, store } = setup();
    const r = await hooks.handle(signed("/webhooks/twilio/voice", { CallSid: callSid, From: "+16025550100", To: "+15555550199" }));
    expect(r.body).toContain("9 1 1");
    expect(r.body).toContain("<Hangup/>");
    expect(store.recordInboundCall).not.toHaveBeenCalled();
  });
  it("records voicemail metadata only", async () => {
    const { hooks, store } = setup();
    const r = await hooks.handle(signed("/webhooks/twilio/recording", { CallSid: callSid, RecordingSid: recordingSid, RecordingDuration: "42", RecordingStatus: "completed", RecordingUrl: "https://api.twilio.com/x" }));
    expect(r.status).toBe(204);
    expect(store.recordVoicemail).toHaveBeenCalledWith({ tenantId: "", callSid, recordingSid, durationSeconds: 42, recordingStatus: "completed" });
  });
  it("escapes agency names in TwiML and validates configuration", () => {
    expect(() => new CareCallWebhooks({ authToken: "", publicBaseUrl: base, lines, store: {} as CareCallStore })).toThrow(/AUTH_TOKEN/);
    expect(() => new CareCallWebhooks({ authToken: token, publicBaseUrl: "http://evil.example", lines, store: {} as CareCallStore })).toThrow(/HTTPS/);
    expect(() => parseCareCallLines('{"4433009205":{"tenantId":"x","agencyName":"A"}}')).toThrow();
    expect(parseCareCallLines(JSON.stringify(lines))).toEqual(lines);
  });
  it("escapes XML in agency names", async () => {
    const store: CareCallStore = { recordInboundCall: vi.fn(async () => {}), recordVoicemail: vi.fn(async () => {}) };
    const hooks = new CareCallWebhooks({ authToken: token, publicBaseUrl: base, store, lines: { "+14433009205": { tenantId, agencyName: "A & B <Care>" } } });
    const r = await hooks.handle(signed("/webhooks/twilio/voice", { CallSid: callSid, From: "+16025550100", To: "+14433009205" }));
    expect(r.body).toContain("A &amp; B &lt;Care&gt;");
  });
});
