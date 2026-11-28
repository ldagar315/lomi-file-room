# Lomi File Room

An end-to-end document extraction and review app for PDFs. It keeps extracted values beside the exact passage used to support them, and preserves review decisions across document versions when that passage is unchanged.

## Run locally

1. Copy `.env.example` to `.env` and set `GROQ_API_KEY` from your Groq account. The default provider is Groq (`openai/gpt-oss-120b`); you can instead select OpenAI with `LLM_PROVIDER=openai`, or Cerebras with `LLM_PROVIDER=cerebras`, and set that provider's key.
2. Run `docker compose up --build` from the repository root.
3. Open [http://localhost:5173](http://localhost:5173). The three sample documents appear after the API starts. Open the invoice first; upload `fixtures/documents/invoice-001.v2.pdf` as its next version to exercise review carry-over.

The API seeds **version 1 only** from the fixture manifest. Groq uses its OpenAI-compatible Chat Completions endpoint and structured JSON output. For a local UI walkthrough without an API key, set `LLM_PROVIDER=mock`; that deterministic sample extractor is a development aid and does not satisfy the assignment's required LLM extraction.

For local development with Postgres and Redis available, run `pnpm install`, then `pnpm dev`. Turborepo starts the API, worker, and Vite UI. Useful commands are `pnpm build`, `pnpm lint`, and `pnpm test`.

## Monorepo

- `apps/api` contains the Express API, migration, fixture seeding, and BullMQ worker. Its `dev` task starts the API and worker together; Docker Compose separates them into services.
- `apps/web` is the Vite + React review UI. It proxies `/api` requests to the API in local and Compose runs.
- `fixtures` holds the PDF inputs, manifest, and field schema.
- `turbo.json` connects build, lint, and test tasks. The API build compiles TypeScript; the test task runs Node's test runner over the evidence and carry-over rules; lint runs ESLint over both apps.

## Data model and versioning

Postgres is the durable system of record:

- `documents` stores the logical document and its type.
- `document_versions` stores each immutable PDF version, its parsed text, and extraction status.
- `extraction_jobs` is a durable job/outbox row with attempts, errors, prompt, raw model response, and completion state.
- `extracted_values` stores one field per version, its extracted value, verified evidence or gap reason, and review decision. Review fields live on the version-scoped value row so the old version keeps the decision that was made for it.

Evidence must first match as an exact substring of that version's parsed text. Only then can it support a value. Evidence identity for carry-over is the field plus a normalized quote (Unicode normalization, removal of zero-width/soft-hyphen characters, whitespace folding, and lowercase). That makes surrounding page text or line wrapping irrelevant while still resetting a value if its supporting passage changes. A changed field becomes pending and keeps the previous value and decision alongside it. Earlier versions and values remain queryable with `GET /api/documents/:id?version=N`.

## Queue and failure recovery

The API transaction writes the version and its `extraction_jobs` row to Postgres before it tries to enqueue the BullMQ job. Redis only coordinates execution; it is not the source of truth. The job id is deterministic per version, and `extracted_values` has a unique `(version_id, field_name)` constraint, so retries cannot duplicate fields.

The worker marks work as running in Postgres and refreshes a heartbeat during extraction. It reconciles queued rows every 15 seconds and turns stale running rows back into queued work. A restart or Redis flush therefore loses queue coordination state, but not the document, reviews, extraction outcome, or recoverable job record. Parsing and LLM errors are persisted as a visible failed state after retries, and the UI offers a retry action.

## Deliberate decisions and limits

- If a new version arrives while the latest version is queued or extracting, the API rejects it with HTTP 409. Upload it again after the current extraction finishes; this avoids ambiguous carry-over against incomplete evidence.
- The first version handles text PDFs. Scanned documents need OCR, which is not included.
- Uploaded PDFs live on the shared Compose volume. For a multi-host deployment, move them to object storage and persist an object key.
- There is no authentication or multi-tenant boundary in this take-home implementation.
- At 10,000 documents, add paginated/searchable list queries, retention and object-storage policies, queue concurrency controls, extraction cost limits, and operational metrics/tracing. Keep Postgres authoritative and partition/archive version data only after measuring query patterns.

## API surface

- `POST /api/documents` — multipart PDF upload with `type` and optional `title`; returns immediately with a queued status.
- `POST /api/documents/:id/versions` — upload a new version; rejected while the current version is queued or extracting.
- `GET /api/documents` — current versions and review progress for the document list.
- `GET /api/documents/:id?version=N` — version status, source text, values, and review history.
- `GET /api/documents/:id/progress` — pending, approved, corrected, and carried-over counts.
- `POST /api/documents/:id/retry?version=N` — retry a failed version (defaults to the latest version).
- `POST /api/values/:id/review` — approve or correct a field, with an optional note.

The same endpoints also accept the unprefixed paths in the take-home brief (for example `POST /documents` and `POST /values/:id/review`).

The original take-home prompt is preserved in [ASSIGNMENT.md](./ASSIGNMENT.md). Submission still requires the code link and a public Gist containing the coding-agent session log; the short explanation video is optional and highlighted in the prompt.
