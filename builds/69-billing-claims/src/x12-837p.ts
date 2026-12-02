// 837P (ASC X12 005010X222A1) professional claim file builder.
// One claim (CLM) per billed service. Must pass a clearinghouse test-file validation before real submission.

export interface BillingSettings {
  billingProviderName: string; npi: string; taxId: string; taxonomy?: string;
  address1: string; city: string; state: string; zip: string;
  submitterId: string; submitterName: string; contactName: string; contactPhone: string;
  receiverId: string; receiverName: string; payerName: string; payerId: string;
  usageIndicator: "T" | "P"; // T = test file, P = production
}
export interface ClientBillingProfile {
  lastName: string; firstName: string; dob: string; gender: "M" | "F" | "U"; memberId: string;
  address1: string; city: string; state: string; zip: string;
}
export interface ClaimLine {
  claimId: string; serviceDate: string; code: string; modifiers: string[]; units: number;
  chargeCents: number; diagnosisCodes: string[]; placeOfService: string; client: ClientBillingProfile;
}

const ELEMENT = "*", SEGMENT = "~", COMPONENT = ":", REPEAT = "^";
/** Strip characters that would break X12 parsing; uppercase per common payer guidance. */
export function x12Text(value: string, max = 60): string {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9 .,&'\-#/]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);
}
const digits = (v: string) => v.replace(/\D/g, "");
const money = (cents: number) => (cents / 100).toFixed(2).replace(/\.00$/, "");
const ccyymmdd = (iso: string) => iso.slice(0, 10).replace(/-/g, "");
const pad = (v: string, n: number) => v.padEnd(n, " ").slice(0, n);

export function build837P(input: { settings: BillingSettings; claims: ClaimLine[]; controlNumber: number; now: Date }): string {
  const { settings: s, claims, controlNumber, now } = input;
  if (!claims.length) throw new Error("BATCH_EMPTY");
  if (claims.length > 5000) throw new Error("BATCH_TOO_LARGE");
  const isaControl = String(controlNumber).padStart(9, "0");
  const date8 = now.toISOString().slice(0, 10).replace(/-/g, ""), time4 = now.toISOString().slice(11, 16).replace(":", "");
  const out: string[] = [];
  const seg = (...e: string[]) => { out.push(e.join(ELEMENT).replace(/\*+$/, "")); };

  // Interchange + functional group envelopes (not counted in SE).
  const header = [
    ["ISA", "00", pad("", 10), "00", pad("", 10), "ZZ", pad(s.submitterId, 15), "ZZ", pad(s.receiverId, 15), date8.slice(2), time4, REPEAT, "00501", isaControl, "0", s.usageIndicator, COMPONENT].join(ELEMENT),
    ["GS", "HC", s.submitterId, s.receiverId, date8, time4, String(controlNumber), "X", "005010X222A1"].join(ELEMENT),
  ];
  const stStart = out.length;
  seg("ST", "837", "0001", "005010X222A1");
  seg("BHT", "0019", "00", "B" + isaControl, date8, time4, "CH");
  seg("NM1", "41", "2", x12Text(s.submitterName), "", "", "", "", "46", s.submitterId);
  seg("PER", "IC", x12Text(s.contactName), "TE", digits(s.contactPhone));
  seg("NM1", "40", "2", x12Text(s.receiverName), "", "", "", "", "46", s.receiverId);
  let hl = 1;
  seg("HL", String(hl), "", "20", "1");
  if (s.taxonomy) seg("PRV", "BI", "PXC", s.taxonomy);
  seg("NM1", "85", "2", x12Text(s.billingProviderName), "", "", "", "", "XX", s.npi);
  seg("N3", x12Text(s.address1, 55));
  seg("N4", x12Text(s.city, 30), s.state.toUpperCase(), digits(s.zip));
  seg("REF", "EI", digits(s.taxId));
  for (const c of claims) {
    hl += 1;
    seg("HL", String(hl), "1", "22", "0");
    seg("SBR", "P", "18", "", "", "", "", "", "", "MC");
    seg("NM1", "IL", "1", x12Text(c.client.lastName, 60), x12Text(c.client.firstName, 35), "", "", "", "MI", x12Text(c.client.memberId, 80).replace(/ /g, ""));
    seg("N3", x12Text(c.client.address1, 55));
    seg("N4", x12Text(c.client.city, 30), c.client.state.toUpperCase(), digits(c.client.zip));
    seg("DMG", "D8", ccyymmdd(c.client.dob), c.client.gender);
    seg("NM1", "PR", "2", x12Text(s.payerName), "", "", "", "", "PI", s.payerId);
    seg("CLM", c.claimId.replace(/-/g, "").slice(0, 20).toUpperCase(), money(c.chargeCents), "", "", [c.placeOfService, "B", "1"].join(COMPONENT), "Y", "A", "Y", "Y");
    seg("HI", ...c.diagnosisCodes.map((d, i) => [i === 0 ? "ABK" : "ABF", d.replace(".", "").toUpperCase()].join(COMPONENT)));
    seg("LX", "1");
    seg("SV1", ["HC", c.code, ...c.modifiers].join(COMPONENT), money(c.chargeCents), "UN", String(c.units), "", "", c.diagnosisCodes.map((_, i) => String(i + 1)).slice(0, 4).join(COMPONENT));
    seg("DTP", "472", "D8", ccyymmdd(c.serviceDate));
  }
  const segmentCount = out.length - stStart + 1;
  seg("SE", String(segmentCount), "0001");
  const trailer = [["GE", "1", String(controlNumber)].join(ELEMENT), ["IEA", "1", isaControl].join(ELEMENT)];
  return [...header, ...out, ...trailer].join(SEGMENT + "\n") + SEGMENT + "\n";
}
