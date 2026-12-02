# Build 66 — CareCall (Twilio voice answering)

- `POST /webhooks/twilio/voice` — answers the call: agency greeting, then 911 / 988 crisis guidance, then voicemail (max 3 min, no transcription).
- `POST /webhooks/twilio/recording` — records voicemail metadata (SID, duration, status). Audio stays in Twilio.
- Every request must carry a valid `X-Twilio-Signature` over `NOVA_PUBLIC_BASE_URL + path`; otherwise 403 and nothing is stored. Implementation cross-checked against the official `twilio` library.
- The dialed number picks the agency via `NOVA_CARECALL_LINES`; unknown numbers hear crisis guidance and nothing is stored.
- Calls are logged idempotently in `nova_carecall_calls` (Twilio retries are safe).
- Enabled only when `TWILIO_AUTH_TOKEN` is set.
- **Twilio BAA required (Security or Enterprise Edition) before real patient calls.**

Next: authenticated call-log API and "called back" tracking (columns already exist), and optional SMS.
