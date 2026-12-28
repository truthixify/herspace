# HerSpace

HerSpace is a personal cycle, pregnancy and everyday care companion designed for one private Fly.io Sprite per person. Its local Node.js service stores the user's history in SQLite. The [specification](docs/spec.md) describes the full design.

## Development

Use Node.js 24 or later, npm and Make. Run `make setup` to install locked dependencies, `make dev` to start the local preview service, and `make ci` for formatting checks, strict type checking, tests and the production build. Run a single suite with `make test TEST=test/storage.test.ts`.

Open [the local phone app](http://127.0.0.1:5173) after starting development. The production build serves the same React app directly from Node. [Newsreader](https://fontsource.org/fonts/newsreader) and [Inter](https://fontsource.org/fonts/inter) are bundled locally with their licenses, so viewing the app requires no third-party font requests.

The store opens `./data/herspace.db` by default. On a Sprite, set `HERSPACE_DB_PATH=/data/herspace.db`. Keep the database private and outside the web root. Preview mode is the default. Live configuration accepts connector identifiers and a model name. Keep provider credentials out of the service environment and disk.

HerSpace supports tracking and preparing questions for a clinician. It does not diagnose or prescribe medication.

## Understanding estimates

The cycle calendar uses the intervals between the most recent six period starts. Its fertile window is an estimate from five days before estimated ovulation through the following day. Dates can shift, especially with irregular cycles. Do not use calendar estimates as contraception. See [Johns Hopkins Medicine on the fertile window](https://www.hopkinsmedicine.org/health/wellness-and-prevention/calculating-your-monthly-fertility-window).

A supplied due date takes priority over the estimate from the first day of the last period. Weekly comparisons are approximate illustrations. See the [NHS due date guide](https://www.nhs.uk/pregnancy/finding-out/due-date-calculator/) and [Cleveland Clinic’s fetal development overview](https://my.clevelandclinic.org/health/articles/7247-fetal-development-stages-of-growth).

The activity catalog draws on NHS guidance for [period discomfort](https://www.nhs.uk/symptoms/period-pain/), [movement](https://www.nhs.uk/pregnancy/keeping-well/exercise/), [back discomfort](https://www.nhs.uk/pregnancy/common-symptoms/back-pain/) and [nausea in pregnancy](https://www.nhs.uk/pregnancy/common-symptoms/vomiting-and-morning-sickness/). Individual circumstances vary. Follow your care team’s advice.

Urgent messages replace routine suggestions. The rules use [CDC maternal warning signs](https://www.cdc.gov/hearher/maternal-warning-signs/index.html) and [NHS guidance on changes in movement](https://www.nhs.uk/pregnancy/keeping-well/your-babys-movements/). Automated text checks can miss symptoms. Do not wait for a reminder or app response before contacting emergency services or a maternity team.

## Medical records

In Vault, sync records and saved briefs from Box. Open a record to read the extracted text. The API returns this text on demand for the current profile through `GET /api/vault/records?id=<record-id>`. Paired PDF and Markdown visit briefs appear as one document and stay out of lab indexing.

Searchable PDFs and UTF-8 text or Markdown notes are parsed locally. Image-only PDFs need a text layer. Flags use a printed label or the report’s own reference range. Unmarked values remain informational. [MedlinePlus explains why reference ranges vary](https://medlineplus.gov/lab-tests/how-to-understand-your-lab-results/).

The Box adapter limits downloads to 64 MiB and uploads to 50 MiB including multipart headers. It generates a one-page PDF and a Markdown copy in `HerSpace/VisitBriefs`. The deletion check addresses only a fixed non-file sentinel. Preview operations use synthetic responses and cannot verify a live gateway policy. See [Fly’s connector catalog](https://fly.io/sprites/ecosystem/) and [Box multipart uploads](https://developer.box.com/guides/uploads/direct/file).

## Voice and memory

Live audio clips must be smaller than 10 MiB. In local preview, the service uses a sample transcript and silent WAV response. It does not transcribe your microphone. The text companion works offline.

For live memory, provision a Pinecone document index named `herspace-memory` with integrated embeddings on the string field `text`. See [document upsert](https://docs.pinecone.io/reference/api/2026-10/data-plane/upsert_documents) and [semantic search](https://docs.pinecone.io/reference/api/2026-10/data-plane/search_documents). For a compatible standard vector index, set `HERSPACE_PINECONE_INDEX_KIND=vectors`. The adapter uses [Pinecone inference](https://docs.pinecone.io/reference/api/2025-10/inference/generate-embeddings) through the same gateway.

## API and access

Run `make build && npm start` to serve the production build on `0.0.0.0:8080`. The [API contract](docs/spec.md#5-http-api-contract) covers JSON, file and audio uploads, and event streaming. The preview launcher passes only non-secret settings to the service. The environment audit checks variable names and never returns values. It cannot certify filesystem contents or prior history.

Preview loads synthetic Amara and Nadia profiles. Set `HERSPACE_DEMO_MODE=false` for an empty personal profile. Live operation defaults to the personal profile. Keep a private service behind access controls and dedicate separate storage and provider accounts to any shared demo. Users of the same demo persona share its records. Never enter real health information into a public demo.

Optional WorkOS audit logs use a custom API connector targeting the WorkOS API, `HERSPACE_WORKOS_CONN_ID` and `HERSPACE_WORKOS_ORG_ID`. To enable owner-only API access, also set `HERSPACE_WORKOS_CLIENT_ID` and `HERSPACE_WORKOS_USER_ID`. A trusted AuthKit front end must supply the signed access token in the Secure, HttpOnly, same-site `__Host-herspace_session` cookie. HerSpace checks the [WorkOS session signature, issuer and claims](https://workos.com/docs/reference/authkit/session-tokens/access-token) and emits [audit events](https://workos.com/docs/reference/audit-logs/event/create) without clinical text. Health checks stay public.
