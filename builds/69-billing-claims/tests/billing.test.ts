import { describe, expect, it } from "vitest";
import { build837P, x12Text, type ClaimLine } from "../src/x12-837p";
import { profile, settings } from "./fixtures";
import { cleanProfile, cleanSettings, prebillChecks, unitsFor, validNpi, type Claim } from "../src/billing";

const line = (over: Partial<ClaimLine> = {}): ClaimLine => ({ claimId: "6900000000004000800000000000c1a1", serviceDate: "2026-11-30", code: "H2014", modifiers: ["HN"], units: 2, chargeCents: 4250,
  diagnosisCodes: ["F32.1", "F43.10"], placeOfService: "11", client: profile, ...over });

describe("837P builder", () => {
  const file = build837P({ settings, claims: [line(), line({ claimId: "c2", code: "H0004", modifiers: [], units: 3, chargeCents: 9000, diagnosisCodes: ["F32.1"] })], controlNumber: 42, now: new Date("2026-12-02T15:30:00Z") });
  const segs = file.trim().split("~\n").map(s => s.replace(/~$/, ""));
  it("has a fixed-width 106-character ISA and matching control numbers across envelopes", () => {
    expect(segs[0]!.length + 1).toBe(106); // + segment terminator
    expect(segs[0]).toContain("*000000042*0*T*:");
    expect(segs.at(-1)).toBe("IEA*1*000000042");
    expect(segs.at(-2)).toBe("GE*1*42");
    expect(segs[1]).toBe("GS*HC*SUB123*OFFALLY*20261202*1530*42*X*005010X222A1");
  });
  it("SE segment count matches ST..SE inclusive", () => {
    const st = segs.findIndex(s => s.startsWith("ST*")), se = segs.findIndex(s => s.startsWith("SE*"));
    expect(segs[se]).toBe(`SE*${se - st + 1}*0001`);
  });
  it("writes subscriber, payer, claim, diagnosis pointers and service lines correctly", () => {
    expect(segs).toContain("NM1*85*2*ABSOLUT CARITAS HOMES LLC*****XX*1234567893");
    expect(segs).toContain("REF*EI*123456789");
    expect(segs).toContain("NM1*IL*1*DOE*JANE****MI*A12345678");
    expect(segs).toContain("DMG*D8*19900412*F");
    expect(segs).toContain("NM1*PR*2*AHCCCS*****PI*866004791");
    expect(segs).toContain("CLM*6900000000004000800000000000C1A1*42.50***11:B:1*Y*A*Y*Y".replace("6900000000004000800000000000C1A1", "6900000000004000800000000000C1A1".slice(0, 20)));
    expect(segs).toContain("HI*ABK:F321*ABF:F4310");
    expect(segs).toContain("SV1*HC:H2014:HN*42.50*UN*2***1:2");
    expect(segs).toContain("SV1*HC:H0004*90*UN*3***1");
    expect(segs).toContain("DTP*472*D8*20261130");
    expect(segs.filter(s => s.startsWith("HL*"))).toEqual(["HL*1**20*1", "HL*2*1*22*0", "HL*3*1*22*0"]);
  });
  it("strips X12 delimiters from free text so a name can't break the file", () => {
    expect(x12Text("O'Brien*~:^ José")).toBe("O'BRIEN JOSE");
    const f = build837P({ settings, claims: [line({ client: { ...profile, lastName: "Smith*~X" } })], controlNumber: 1, now: new Date() });
    expect(f).toContain("NM1*IL*1*SMITH X*JANE");
  });
  it("refuses an empty batch", () => { expect(() => build837P({ settings, claims: [], controlNumber: 1, now: new Date() })).toThrow("BATCH_EMPTY"); });
});

describe("billing rules", () => {
  it("validates NPI check digits", () => { expect(validNpi("1234567893")).toBe(true); expect(validNpi("1234567890")).toBe(false); });
  it("uses the midpoint rule for units", () => {
    expect([7, 8, 15, 22, 23, 60].map(m => unitsFor(m, 15))).toEqual([0, 1, 1, 1, 2, 4]);
    expect(unitsFor(45, 60)).toBe(1); expect(unitsFor(29, 60)).toBe(0);
  });
  it("validates settings and client profiles", () => {
    expect(cleanSettings(settings).npi).toBe("1234567893");
    expect(() => cleanSettings({ ...settings, npi: "1234567890" })).toThrow("NPI_CHECK_DIGIT_INVALID");
    expect(() => cleanSettings({ ...settings, taxId: "12-34" })).toThrow("TAX_ID_INVALID");
    expect(cleanProfile({ ...profile, memberId: "a12345678" }).memberId).toBe("A12345678");
    expect(() => cleanProfile({ ...profile, dob: "2999-01-01" })).toThrow("DOB_INVALID");
  });
  it("pre-bill checks explain every denial risk in plain language", () => {
    const claim = { serviceDate: "2026-12-05", units: 1, diagnosisCodes: ["F32"], status: "ready" } as Claim;
    expect(prebillChecks(claim, { settings: null, profile: null, service: undefined, noteStatus: "draft", today: "2026-12-02" })).toEqual([
      "Note is not approved", "Agency billing settings are incomplete", "Client billing info is incomplete", "Service code not found", "Service date is in the future"]);
    const ok = { serviceDate: "2026-11-30", units: 2, diagnosisCodes: ["F32.1"] } as Claim;
    expect(prebillChecks(ok, { settings, profile, service: { id: "s", code: "H2014", modifiers: [], description: "x", unitMinutes: 15, rateCents: 2125, active: true }, noteStatus: "approved", today: "2026-12-02" })).toEqual([]);
    expect(prebillChecks({ ...ok, serviceDate: "2026-01-02", diagnosisCodes: ["BAD"] } as Claim, { settings, profile, service: { id: "s", code: "H2014", modifiers: [], description: "x", unitMinutes: 15, rateCents: 1, active: false }, noteStatus: "approved", today: "2026-12-02" }))
      .toEqual(["Service code is inactive", "Service is over 180 days old; check the payer's timely filing limit", "Diagnosis code missing or invalid"]);
  });
});
