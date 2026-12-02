# Build 69 — Billing and Claims

**Rule: sign-to-bill.** A claim can only be created from a supervisor-approved note, and each note can carry one live claim (a voided claim frees the note).

**Flow:** Billing settings (agency NPI/EIN, clearinghouse and payer IDs) → service codes (HCPCS + modifiers, minutes per unit, rate) → client billing info (name, DOB, sex, member ID, address) → "Bill this service" on an approved note (service, date, minutes, ICD-10 codes, place of service) → Billing tab shows pre-bill checks → "Create claim file" builds one 837P with every clean claim → mark each claim paid or denied.

- Units use the midpoint rule (a unit counts once half of it was provided; 15-min units: 8 min = 1, 23 min = 2). Confirm against your payer's billing manual.
- Pre-bill checks: note approved, settings complete (NPI check digit, EIN), client info complete, service active, date not in future, older than 180 days flagged, ICD-10 format.
- 837P (005010X222A1): one CLM + SV1 per claim, subscriber = patient, Medicaid (SBR09 = MC). Free text is stripped of X12 delimiters. File type defaults to **Test** until set to Production.
- Roles: supervisors read and create claims; owners/administrators also manage settings, build claim files and download them. Clinicians don't see billing.
- Every change is in an append-only billing audit log.

**Verified:** unit tests (837P envelope, ISA width, SE count, segment content, delimiter stripping, NPI, units, checks), live PostgreSQL flow, browser walkthrough including downloading and checking the 837P file.

**Before sending real claims:**
- Enroll with a clearinghouse (e.g. Office Ally) and AHCCCS/your payer; get submitter, receiver and payer IDs.
- Send **test** files until the clearinghouse confirms they pass its 837P validation (some payers need extra segments such as rendering provider 2310B, prior authorization REF*G1, or AHCCCS-specific values).
- Not yet built: rendering provider loop, prior authorizations, secondary payers, ERA/835 auto-posting, claim resubmission/corrections (frequency 7/8).
