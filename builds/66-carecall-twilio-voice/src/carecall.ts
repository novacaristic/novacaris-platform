// Build 66 — NovaCarïs CareCall: inbound voice answering for agency phone lines (Twilio).
// - Every webhook must carry a valid X-Twilio-Signature computed over the PUBLIC URL; otherwise 403.
// - The dialed number decides the tenant (agency). Unknown numbers get a generic message and no data is stored.
// - Callers always hear 911 / 988 crisis guidance first.
// - Voicemail audio stays in Twilio; only call metadata (SIDs, numbers, status, duration) is stored here.
//   Twilio must be covered by a signed BAA before real patient calls are routed to this line.
import { createHmac, timingSafeEqual } from "node:crypto";

export interface CareCallLine { tenantId: string; agencyName: string; }
export interface CareCallStore {
  recordInboundCall(call: { tenantId: string; callSid: string; fromNumber: string; toNumber: string; callStatus: string; receivedAt: string }): Promise<void>;
  recordVoicemail(v: { tenantId: string; callSid: string; recordingSid: string; durationSeconds: number; recordingStatus: string }): Promise<void>;
}
export interface CareCallOptions {
  authToken: string;
  publicBaseUrl: string;               // e.g. https://app.novacaris.com — Host headers behind a load balancer are not trusted
  lines: Record<string, CareCallLine>; // E.164 number → agency
  store: CareCallStore;
  now?: () => Date;
}
export interface WebhookRequest { method: string; path: string; rawBody: string; headers: Record<string, string | undefined>; }
export interface WebhookResponse { status: number; body: string; contentType: string; }

export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const payload = Object.keys(params).sort().reduce((acc, key) => acc + key + params[key], url);
  return createHmac("sha1", authToken).update(Buffer.from(payload, "utf8")).digest("base64");
}
function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a); const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&apos;");
}
const E164 = /^\+[1-9]\d{6,14}$/;
const SID = (prefix: string) => new RegExp(`^${prefix}[0-9a-fA-F]{32}$`);
const twiml = (inner: string): WebhookResponse => ({ status: 200, contentType: "text/xml; charset=utf-8", body: `<?xml version="1.0" encoding="UTF-8"?><Response>${inner}</Response>` });
const CRISIS = "If this is an emergency, please hang up and dial 9 1 1. If you are in a mental health crisis, you can call or text 9 8 8 at any time.";

export class CareCallWebhooks {
  private readonly base: string;
  constructor(private readonly options: CareCallOptions) {
    if (!options.authToken?.trim()) throw new Error("STARTUP_BLOCKED_MISSING_TWILIO_AUTH_TOKEN");
    const base = new URL(options.publicBaseUrl);
    if (base.protocol !== "https:" && base.hostname !== "localhost") throw new Error("CARECALL_PUBLIC_BASE_URL_MUST_BE_HTTPS");
    this.base = base.origin;
    for (const number of Object.keys(options.lines)) if (!E164.test(number)) throw new Error("CARECALL_LINE_NUMBER_INVALID");
  }

  async handle(req: WebhookRequest): Promise<WebhookResponse> {
    if (req.method !== "POST") return { status: 405, contentType: "text/plain", body: "METHOD_NOT_ALLOWED" };
    const params = Object.fromEntries(new URLSearchParams(req.rawBody));
    const signature = req.headers["x-twilio-signature"] ?? "";
    const expected = twilioSignature(this.options.authToken, this.base + req.path, params);
    if (!signature || !safeEqual(signature, expected)) return { status: 403, contentType: "text/plain", body: "SIGNATURE_INVALID" };

    const line = this.options.lines[params.To ?? ""];
    if (req.path === "/webhooks/twilio/voice") return this.incomingCall(params, line);
    if (req.path === "/webhooks/twilio/recording") return this.recording(params, line);
    return { status: 404, contentType: "text/plain", body: "ROUTE_NOT_FOUND" };
  }

  private async incomingCall(p: Record<string, string>, line: CareCallLine | undefined): Promise<WebhookResponse> {
    if (!line) return twiml(`<Say>${xmlEscape(CRISIS)}</Say><Say>This number is not currently in service. Goodbye.</Say><Hangup/>`);
    if (!SID("CA").test(p.CallSid ?? "")) return { status: 400, contentType: "text/plain", body: "CALL_SID_INVALID" };
    await this.options.store.recordInboundCall({
      tenantId: line.tenantId, callSid: p.CallSid,
      fromNumber: E164.test(p.From ?? "") ? p.From : "unknown", toNumber: p.To,
      callStatus: (p.CallStatus ?? "ringing").slice(0, 32), receivedAt: (this.options.now?.() ?? new Date()).toISOString(),
    });
    const callback = xmlEscape(this.base + "/webhooks/twilio/recording");
    return twiml(
      `<Say>Thank you for calling ${xmlEscape(line.agencyName)}.</Say>` +
      `<Say>${xmlEscape(CRISIS)}</Say>` +
      `<Say>Please leave your name, a call back number, and a short message after the tone, and a staff member will return your call.</Say>` +
      `<Record maxLength="180" playBeep="true" timeout="8" recordingStatusCallback="${callback}" recordingStatusCallbackMethod="POST"/>` +
      `<Say>We did not receive a message. Goodbye.</Say>`);
  }

  private async recording(p: Record<string, string>, line: CareCallLine | undefined): Promise<WebhookResponse> {
    // Recording status callbacks don't always include To; the store matches on tenant + CallSid when it can.
    if (!SID("CA").test(p.CallSid ?? "") || !SID("RE").test(p.RecordingSid ?? "")) return { status: 400, contentType: "text/plain", body: "SID_INVALID" };
    const duration = Number.parseInt(p.RecordingDuration ?? "0", 10);
    await this.options.store.recordVoicemail({
      tenantId: line?.tenantId ?? "", callSid: p.CallSid, recordingSid: p.RecordingSid,
      durationSeconds: Number.isFinite(duration) && duration >= 0 ? duration : 0,
      recordingStatus: (p.RecordingStatus ?? "unknown").slice(0, 32),
    });
    return { status: 204, contentType: "text/plain", body: "" };
  }
}

/** Parses NOVA_CARECALL_LINES='{"+14433009205":{"tenantId":"…","agencyName":"Absolut Caritas Homes"}}' */
export function parseCareCallLines(json: string | undefined): Record<string, CareCallLine> {
  if (!json?.trim()) return {};
  const parsed = JSON.parse(json) as Record<string, CareCallLine>;
  for (const [number, line] of Object.entries(parsed)) {
    if (!E164.test(number) || typeof line?.tenantId !== "string" || typeof line?.agencyName !== "string" || !line.agencyName.trim() || line.agencyName.length > 80) {
      throw new Error("CARECALL_LINES_INVALID");
    }
  }
  return parsed;
}
