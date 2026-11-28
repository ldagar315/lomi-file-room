import { randomUUID } from "node:crypto";

export interface ExpectedField {
  field: string;
  type: string;
}

export interface ModelField {
  field: string;
  value: string | number | null;
  evidence?: string | null;
  reason?: string | null;
}

export interface PreviousValue {
  extracted_value: unknown;
  evidence: string | null;
  review_status: "pending" | "approved" | "corrected";
  reviewed_value: unknown;
  reviewer_note: string | null;
}

export interface ValueRecord {
  id: string;
  field_name: string;
  field_type: string;
  extracted_value: string | number | null;
  evidence: string | null;
  gap_reason: string | null;
  review_status: "pending" | "approved" | "corrected";
  reviewed_value: unknown;
  reviewer_note: string | null;
  carried_over: boolean;
  previous_version_value: unknown;
  previous_review_status: string | null;
  previous_reviewed_value: unknown;
  previous_note: string | null;
}

export function normalizeEvidence(evidence: string): string {
  return evidence.normalize("NFKC").replace(/[\u00ad\u200b]/g, "").replace(/\s+/g, " ").trim().toLowerCase();
}

export function evidenceAppearsVerbatim(documentText: string, evidence: string | null | undefined): evidence is string {
  return Boolean(evidence && documentText.includes(evidence));
}

export function buildValueRecords(
  fields: ExpectedField[],
  modelFields: ModelField[],
  documentText: string,
  previous: Map<string, PreviousValue> = new Map()
): ValueRecord[] {
  const byName = new Map<string, ModelField>();
  for (const candidate of modelFields) {
    if (fields.some((field) => field.field === candidate.field) && !byName.has(candidate.field)) {
      byName.set(candidate.field, candidate);
    }
  }

  return fields.map((field) => {
    const candidate = byName.get(field.field);
    const prior = previous.get(field.field);
    const exactEvidence = evidenceAppearsVerbatim(documentText, candidate?.evidence) ? candidate.evidence : null;
    const supportedValue = exactEvidence && candidate?.value !== null && candidate?.value !== undefined
      ? candidate.value
      : null;
    const gapReason = supportedValue === null
      ? (candidate?.reason?.trim() || (candidate?.evidence
          ? "The quoted evidence was not found verbatim in this version."
          : "No supporting passage was found in this version."))
      : null;
    const unchanged = Boolean(
      prior?.evidence && exactEvidence && normalizeEvidence(prior.evidence) === normalizeEvidence(exactEvidence)
    );

    return {
      id: randomUUID(),
      field_name: field.field,
      field_type: field.type,
      extracted_value: supportedValue,
      evidence: exactEvidence,
      gap_reason: gapReason,
      review_status: unchanged && prior ? prior.review_status : "pending",
      reviewed_value: unchanged && prior ? prior.reviewed_value : null,
      reviewer_note: unchanged && prior ? prior.reviewer_note : null,
      carried_over: unchanged,
      previous_version_value: prior && !unchanged ? prior.extracted_value : null,
      previous_review_status: prior && !unchanged ? prior.review_status : null,
      previous_reviewed_value: prior && !unchanged ? prior.reviewed_value : null,
      previous_note: prior && !unchanged ? prior.reviewer_note : null
    };
  });
}

export function valueForDisplay(row: Pick<ValueRecord, "review_status" | "reviewed_value" | "extracted_value">): unknown {
  return row.review_status !== "pending" && row.reviewed_value !== null
    ? row.reviewed_value
    : row.extracted_value;
}
