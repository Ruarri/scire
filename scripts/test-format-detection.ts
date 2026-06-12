import { detectBatesFormat } from "../src/services/bates.js";

// Synthetic filename set exercising the detector's patterns:
// simple ranges, inline 6-digit, brackets, prefixes, dates,
// and case-number tokens. No real production data.
const filenames = [
  "1-200 _ County Court.pdf",
  "0201 - ACME 000210 Grievance GRV 123-22.pdf",
  "0250 - ACME 000260 Notice GRV 456-22.pdf",
  "0300 - ACME 000305 03.04.24 INSPECTION.pdf",
  "0306 - 0320 03.07.24 Search Orders.pdf",
  "0400 - ACME 000620 INTAKE.pdf",
  "0640 - ACME 000700 Summary 04.06.24.pdf",
  "0800 - 0812 SHIFT LOG 05.01.24.pdf",
  "0820 - ACME DEFS 003500 POLICY MANUAL.pdf",
  "3600 - ACME DEFS 003620 AGENCY DIRECTIVE 100.pdf",
  "0700 ABC-22-0001 [0700-0742].pdf",
  "0805 COM-2021-0001 (Complaint) [0805].pdf",
  "0810-0815 INSPECTION.pdf",
];

const profile = detectBatesFormat(filenames);

console.log("=== BATES FORMAT PROFILE ===");
console.log(JSON.stringify(profile, null, 2));
console.log();
console.log("=== WHAT GETS SENT TO OCR PROMPT ===");
console.log(profile?.description);
