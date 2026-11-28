import OpenAI from "openai";
import { expectedFields } from "./config";
import { ModelField } from "./core";

export interface ExtractionResult {
  fields: ModelField[];
  prompt: string;
  rawResponse: unknown;
}

export function makePrompt(type: string, text: string): string {
  const fields = expectedFields[type] || [];
  const fieldList = fields.map((field) => "- " + field.field + " (" + field.type + ")").join("\n");
  return [
    "Extract the requested fields from the document text below.",
    "For each field, return its value, an exact verbatim evidence quote copied from the text, and a short reason when the field cannot be found.",
    "Never infer or guess. If a field is absent, return value null, evidence null, and explain why.",
    "Use an ISO date for dates. Keep money and percentages readable as printed.",
    "Fields:\n" + fieldList,
    "Document text:\n" + text
  ].join("\n\n");
}

function mockFields(type: string, text: string): ModelField[] {
  const extract = (field: string, pattern: RegExp, value: (match: RegExpMatchArray) => string | number = (match) => match[1].trim()): ModelField => {
    const match = text.match(pattern);
    return match
      ? { field, value: value(match), evidence: match[0] }
      : { field, value: null, evidence: null, reason: "The sample text did not contain a matching passage." };
  };
  const rules: Record<string, Array<ModelField>> = {
    invoice: [
      extract("invoice_number", /Invoice Number: ([^\n]+)/),
      extract("issue_date", /Issue Date: ([^\n]+)/, (m) => m[1]),
      extract("due_date", /Due Date: ([^\n]+)/, (m) => m[1]),
      extract("vendor_name", /^([^\n]+ LLC)/m),
      extract("total_amount", /Total Due:\s+([$][\d,.]+)/)
    ],
    lease: [
      extract("tenant_name", /between [\s\S]*?\("Landlord"\) and ([\s\S]*?\("Tenant"\))/s, (m) => m[1].replace(/ \("Tenant"\)/, "").trim()),
      extract("monthly_rent", /monthly rent of ([^,\n]+)/),
      extract("security_deposit", /sum of ([^\s]+) as a security deposit/),
      extract("lease_start", /commencing on ([A-Za-z]+ \d{1,2}, \d{4})/, (m) => new Date(m[1]).toISOString().slice(0, 10)),
      extract("term_months", /term of this Lease shall be ([\s\S]+?months?)/s, (m) => {
        const number = m[1].match(/\((\d+)\)/);
        return number ? Number(number[1]) : m[1].trim();
      })
    ],
    market_report: [
      extract("report_quarter", /Reporting Period: ([^\n]+)/),
      extract("market_area", /Market Area: ([^\n]+)/),
      extract("vacancy_rate", /vacancy rate declined to ([\d.]+%)/),
      extract("average_rent_1br", /Average asking rent for a one-bedroom unit reached ([^,\n]+)/),
      extract("year_over_year_rent_growth", /a year-over-year increase of ([\d.]+%)/),
      extract("median_household_income", /(?:median household income of|median household income reached) ([^,\n]+)/i)
    ]
  };
  return rules[type] || [];
}

export class LlmExtractionError extends Error {
  rawResponse: unknown;

  constructor(message: string, rawResponse?: unknown) {
    super(message);
    this.name = "LlmExtractionError";
    this.rawResponse = rawResponse;
  }
}

export async function extractFields(type: string, text: string, prompt = makePrompt(type, text)): Promise<ExtractionResult> {
  const provider = process.env.LLM_PROVIDER || "openai";
  if (provider === "mock") {
    const fields = mockFields(type, text);
    return { fields, prompt, rawResponse: { provider: "mock", fields } };
  }

  if (provider !== "openai" && provider !== "cerebras" && provider !== "groq") {
    throw new Error(`Unsupported LLM_PROVIDER "${provider}". Use openai, cerebras, groq, or mock.`);
  }

  const isCerebras = provider === "cerebras";
  const isGroq = provider === "groq";
  const apiKeyName = isCerebras ? "CEREBRAS_API_KEY" : isGroq ? "GROQ_API_KEY" : "OPENAI_API_KEY";
  const apiKey = isCerebras
    ? process.env.CEREBRAS_API_KEY
    : isGroq ? process.env.GROQ_API_KEY : process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error(`${apiKeyName} is not configured. Add it to .env, or set LLM_PROVIDER=mock for a local-only walkthrough.`);
  }
  const client = new OpenAI({
    apiKey,
    ...(isCerebras ? { baseURL: "https://api.cerebras.ai/v1" } : {}),
    ...(isGroq ? { baseURL: "https://api.groq.com/openai/v1" } : {})
  });
  const expected = expectedFields[type] || [];
  const response = await client.chat.completions.create({
    model: isCerebras
      ? process.env.CEREBRAS_MODEL || "gpt-oss-120b"
      : isGroq
        ? process.env.GROQ_MODEL || "openai/gpt-oss-120b"
        : process.env.OPENAI_MODEL || "gpt-4o-mini",
    temperature: isGroq ? 0.1 : 0,
    messages: [
      { role: "system", content: "You extract factual document fields and provide exact source evidence. Never guess." },
      { role: "user", content: prompt }
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: "document_fields",
        strict: true,
        schema: {
          type: "object",
          additionalProperties: false,
          properties: {
            fields: {
              type: "array",
              items: {
                type: "object",
                additionalProperties: false,
                properties: {
                  field: { type: "string", enum: expected.map((field) => field.field) },
                  value: { anyOf: [{ type: "string" }, { type: "number" }, { type: "null" }] },
                  evidence: { anyOf: [{ type: "string" }, { type: "null" }] },
                  reason: { type: "string" }
                },
                required: ["field", "value", "evidence", "reason"]
              }
            }
          },
          required: ["fields"]
        }
      }
    }
  });
  const content = response.choices[0]?.message.content;
  if (!content) throw new LlmExtractionError("The LLM returned an empty response.", response);
  let parsed: { fields?: ModelField[] };
  try {
    parsed = JSON.parse(content) as { fields?: ModelField[] };
  } catch {
    throw new LlmExtractionError("The LLM response was not valid JSON.", response);
  }
  return { fields: Array.isArray(parsed.fields) ? parsed.fields : [], prompt, rawResponse: response };
}
