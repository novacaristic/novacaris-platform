# Build 68 — Clinician Web App

The staff-facing NovaCarïs EHR screens, served by the Build 55 runtime at `/` (the recovery dashboard moves to `/ops`).

**Screens:** staff sign-in (Cognito managed login, MFA, PKCE) · client list + add client (supervisor/owner/admin) · client chart with notes · S.I.R.P. progress note editor (save, revise, submit) · NovaClerk scribe panel · supervisor review queue (approve / request changes, comment required, never your own note) · CareCall log with "mark called back" · note history.

**New API (`/api/records/*`):** `me`, `cases` (GET/POST), `cases/:id/notes`, `notes/:id`, `notes/:id/revise` (author only, draft or changes-requested, optimistic version), `review-queue`, `calls`, `calls/:sid/callback` (audited, append-only).

**Migration:** `sql/build_68_clinical_records.sql` — client label on cases, `draft_revised` audit action, CareCall callback audit.

**Security:** single self-contained page, no third-party scripts; all data rendered as text (no HTML injection); CSP limits network calls to this server and the Cognito domain; HSTS; tokens kept in tab session storage only and cleared on sign-out.

**Verified:** unit + live PostgreSQL tests; full browser walkthrough (supervisor adds client → clinician drafts with NovaClerk, completes plan, submits → supervisor approves → clinician sees approval and history → call marked called back), desktop and phone, zero console errors.

**Not yet:** face sheet, treatment plans, medications/MAR, incidents, assessments (PHQ-9/GAD-7), billing, scheduling — designed in the prototype chats, to be rebuilt on this backend next.
