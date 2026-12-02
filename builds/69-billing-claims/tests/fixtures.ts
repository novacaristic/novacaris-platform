import type { BillingSettings } from "../src/x12-837p";

export const settings: BillingSettings = {
  billingProviderName: "Absolut Caritas Homes LLC", npi: "1234567893", taxId: "123456789", taxonomy: "251S00000X",
  address1: "100 Main St", city: "Phoenix", state: "AZ", zip: "85001", submitterId: "SUB123", submitterName: "Absolut Caritas Homes",
  contactName: "Pascal", contactPhone: "6025550100", receiverId: "OFFALLY", receiverName: "Office Ally", payerName: "AHCCCS", payerId: "866004791", usageIndicator: "T",
};
export const profile = { lastName: "Doe", firstName: "Jane", dob: "1990-04-12", gender: "F" as const, memberId: "A12345678", address1: "1 Elm St", city: "Phoenix", state: "AZ", zip: "85002" };
