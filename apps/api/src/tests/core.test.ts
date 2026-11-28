import assert from "node:assert/strict";
import test from "node:test";
import { buildValueRecords, evidenceAppearsVerbatim, normalizeEvidence, valueForDisplay } from "../core";

test("evidence validation requires an exact substring in the parsed version text", () => {
  const source = "Issue Date: 2025-09-14\nTotal Due: $5,230.29";
  assert.equal(evidenceAppearsVerbatim(source, "Issue Date: 2025-09-14"), true);
  assert.equal(evidenceAppearsVerbatim(source, "Issue date: 2025-09-14"), false);
  assert.equal(evidenceAppearsVerbatim(source, "Invoice Date: 2025-09-14"), false);
});

test("unsupported evidence becomes a gap instead of retaining the model value", () => {
  const [record] = buildValueRecords(
    [{ field: "issue_date", type: "date" }],
    [{ field: "issue_date", value: "2025-09-14", evidence: "Issue Date: 2025-09-15" }],
    "Issue Date: 2025-09-14"
  );
  assert.equal(record.extracted_value, null);
  assert.equal(record.evidence, null);
  assert.match(record.gap_reason || "", /not found verbatim/i);
});

test("matching evidence carries a review across surrounding text changes", () => {
  const fields = [{ field: "vendor_name", type: "string" }];
  const previous = new Map([
    ["vendor_name", {
      extracted_value: "Meridian Office Supplies LLC",
      evidence: "Vendor: Meridian Office Supplies LLC",
      review_status: "corrected" as const,
      reviewed_value: "Meridian Office Supplies",
      reviewer_note: "Use the shortened trading name."
    }]
  ]);
  const [record] = buildValueRecords(
    fields,
    [{ field: "vendor_name", value: "Meridian Office Supplies LLC", evidence: "Vendor: Meridian Office Supplies LLC" }],
    "New cover sheet\n\nVendor: Meridian Office Supplies LLC\nOther revised terms",
    previous
  );
  assert.equal(record.carried_over, true);
  assert.equal(record.review_status, "corrected");
  assert.equal(record.reviewed_value, "Meridian Office Supplies");
  assert.equal(record.reviewer_note, "Use the shortened trading name.");
  assert.equal(valueForDisplay(record), "Meridian Office Supplies");
});

test("changed evidence returns to pending and preserves the previous review context", () => {
  const previous = new Map([
    ["due_date", {
      extracted_value: "2025-10-14",
      evidence: "Due Date: 2025-10-14",
      review_status: "approved" as const,
      reviewed_value: "2025-10-14",
      reviewer_note: "Checked against the signed invoice."
    }]
  ]);
  const [record] = buildValueRecords(
    [{ field: "due_date", type: "date" }],
    [{ field: "due_date", value: "2025-11-13", evidence: "Due Date: 2025-11-13" }],
    "Due Date: 2025-11-13",
    previous
  );
  assert.equal(record.carried_over, false);
  assert.equal(record.review_status, "pending");
  assert.equal(record.previous_version_value, "2025-10-14");
  assert.equal(record.previous_review_status, "approved");
  assert.equal(record.previous_note, "Checked against the signed invoice.");
});

test("an approval carries the reviewed value even if a later extraction differs", () => {
  const previous = new Map([
    ["total_amount", {
      extracted_value: "$5,230.29",
      evidence: "Total Due: $5,230.29",
      review_status: "approved" as const,
      reviewed_value: "$5,230.29",
      reviewer_note: null
    }]
  ]);
  const [record] = buildValueRecords(
    [{ field: "total_amount", type: "money" }],
    [{ field: "total_amount", value: "$5,230.29 USD", evidence: "Total Due: $5,230.29" }],
    "Total Due: $5,230.29",
    previous
  );
  assert.equal(record.carried_over, true);
  assert.equal(record.review_status, "approved");
  assert.equal(valueForDisplay(record), "$5,230.29");
});

test("evidence identity tolerates whitespace, case, and unicode presentation changes", () => {
  assert.equal(normalizeEvidence("Total\u00a0Due:  $5,230.29"), normalizeEvidence("total due: $5,230.29"));
});
