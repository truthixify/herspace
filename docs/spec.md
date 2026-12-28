# HerSpace: Authoritative Technical & Product Specification

**Product:** HerSpace (Whole-Life Women's Health, Cycle, Pregnancy & Voice Companion)
**Runtime:** Dedicated Hardware-Isolated Fly.io Sprite (Sprites 2, Node.js 24+ ESM)
**Status:** Authoritative design specification

---

## 1. Product Purpose & Core Promise

**HerSpace** is a private, mobile-first personal companion built around a woman's entire physical
and emotional rhythm. Rather than acting like a cold period spreadsheet or an ad-funded health
surveillance app, HerSpace behaves like a warm, observant, always-with-you friend on her phone:

1. **Whole-Cycle & Real-Time Awareness:** Tracks menstrual, follicular, ovulatory, and luteal
   phases, predicts upcoming periods and fertile windows from her actual logged history, tracks
   mood, energy, sleep, hydration, cravings, and symptoms, and delivers proactive real-time updates
   and gentle check-in reminders.
2. **A Real Voice & Text Friend:** Lets her talk hands-free (while cramping in bed, commuting, or
   exhausted) and hear warm, calm spoken replies and tailored comfort suggestions.
3. **Actionable Pain-Relief & Lifestyle Care:** Recommends gentle, non-pharmacological comfort
   activities matched to her exact phase, symptoms, and past what-worked-for-me history (heat
   therapy timers, guided lower-back stretches, breathing resets, warm tea/hydration pacing, gentle
   movement, rest windows).
4. **Seamless Pregnancy Mode:** With one tap, shifts her entire companion into week-by-week
   pregnancy support (gestational week and trimester calculator, fetal growth milestones,
   trimester-safe symptom and comfort guidance, kick/symptom check-ins, and OB-GYN appointment
   preparation) without losing her prior cycle and medical history.
5. **Private Medical Vault & OB-GYN Visit Prep:** Reads her uploaded lab panels, prescriptions, and
   ultrasound summaries directly from her own **Box** vault, extracts structured biomarkers locally
   on her Sprite, connects them to her longitudinal symptom memory in **Pinecone**, and writes a
   clean 1-page **"Next OB-GYN Visit Brief"** back to Box.
6. **Her Own Private Computer, Not a Surveillance Cloud:** Each woman's companion runs inside her
   own hardware-isolated, persistent Linux **Fly.io Sprite**. Her intimate health database lives on
   her Sprite's durable disk (SQLite), never a shared multi-tenant ad-tech server, and every
   external API call routes through **Fly.io Sprites Connectors** so raw API keys never enter the
   Sprite.

---

## 2. Architecture Overview

```
+-------------------------------------------------------------------------+
| Mobile-First Phone Companion (React + Vite + Tailwind + Framer Motion)  |
| - Mobile shell (Today · Voice Friend · Relief · Vault · Mode Switch)    |
| - Real-time SSE notification & reminder stream (/api/events)            |
| - Discreet "Inspect Sprite" drawer (live zero-key & Connector traces)   |
+------------------------------------+------------------------------------+
                                     | HTTPS (Fly Per-Service Public URL)
                                     v
+-------------------------------------------------------------------------+
| Dedicated Fly.io Sprite (Sprites 2, Hardware-Isolated Linux MicroVM)    |
| Registered service: `http` on 0.0.0.0:8080 (`sprite-env service`)       |
|                                                                         |
|  1. API & SSE Server (`src/server/`)                                    |
|  2. Cycle & Pregnancy Engine (`src/domain/cycle.ts`, `pregnancy.ts`)    |
|  3. Clinical Safety Guardrail Classifier (`src/domain/safety.ts`)       |
|  4. Proactive Reminder Scheduler (`src/domain/scheduler.ts`)            |
|  5. Local PDF & Document Extractor (`src/vault/pdf-extractor.ts`)       |
|  6. Companion Orchestrator (`src/agent/orchestrator.ts`)                |
|  7. Durable SQLite Store (`/data/herspace.db` on Sprite durable disk)   |
|  8. Zero-Key Audit & Trace Ring Buffer (`src/connectors/telemetry.ts`)  |
+----+--------------------+--------------------+--------------------+-----+
     |                    |                    |                    |
     | Sprites 2 Gateway: http://sprite.internal/v1/gateway/<provider>/<id>/...
     | (Zero API keys stored inside Sprite env or disk; deny-by-default policies)
     v                    v                    v                    v
+---------+        +------------+        +------------+       +-----------+
|   Box   |        |  Deepgram  |        |  Pinecone  |       |    LLM    |
|  Vault  |        | Voice I/O  |        | Body Memory|       | Connector |
| (Read/  |        | /v1/listen |        | 2026-10    |       | (OpenRtr/ |
| Upload; |        | /v1/speak  |        | Upsert &   |       | Anthropic/|
| DELETE  |        |            |        | Semantic   |       | Gemini)   |
| blocked)|        |            |        | Query      |       |           |
+---------+        +------------+        +------------+       +-----------+
                                                                    |
                   Optional: WorkOS AuthKit / Audit Logs (SDK or Custom API Connector)
```

---

## 3. Verified Fly.io Sprites 2 & Connector Contracts

All external integrations MUST obey the verified Fly.io Sprites 2 platform specifications:

### 3.1 Sprite Runtime & Lifecycle

- **Gateway Base URL:**
  - Sprites 2 (default): `http://sprite.internal/v1/gateway`
  - Sprites 1 (fallback via `HERSPACE_GATEWAY_BASE_URL`): `https://api.sprites.dev/v1/gateway`
  - Pattern: `<gateway_base>/<provider>/<connection_id>/<provider_path>`
- **Zero-Key Invariant:** No provider API key or OAuth token (`BOX_*`, `DEEPGRAM_*`, `PINECONE_*`,
  `OPENAI_*`, `ANTHROPIC_*`, `OPENROUTER_*`) is ever placed in the Sprite's environment variables or
  written to disk. Only non-secret connector identifiers (`HERSPACE_BOX_CONN_ID`,
  `HERSPACE_DEEPGRAM_CONN_ID`, `HERSPACE_PINECONE_CONN_ID`, `HERSPACE_LLM_CONN_ID`, optional
  `HERSPACE_WORKOS_CONN_ID`) are configured.
- **Per-Service HTTP Registration:**
  - Server listens on `0.0.0.0:${PORT || 8080}`.
  - Registered via `sprite-env service register http --port 8080 --protocol http -- npm start`.
  - Sleeping Sprite wakes automatically on incoming HTTP request or scheduled automation trigger,
    keeping `/data/herspace.db` intact on durable disk across sleeps and restarts.
- **Checkpoints & Forking:**
  - Clean base Sprite state can be checkpointed before loading demo personas or onboarding a new
    user, and forked (`fly sprites fork`) to instantiate a completely isolated personal Sprite per
    user.

### 3.2 Box Connector Contract

- **Verified Capabilities:** OAuth `root_readwrite`; read/list folders, download files (`<= 64 MiB`
  per response; Range supported for larger files), create folders, upload files/versions (`<= 50 MiB`
  including multipart overhead; chunked uploads not supported).
- **Native Gateway Safety Invariant:** Fly's Box Connector **natively refuses deletion, sharing
  changes, and account administration**. HerSpace relies on and visibly surfaces this guarantee in
  the `Inspect Sprite` drawer (including a live 1-click **"Verify Delete Protection"** probe showing
  the gateway blocking a test `DELETE` call).
- **Folder Layout in User's Box:**
  - `/HerSpace/Records/` (incoming lab PDFs, prescriptions, ultrasound summaries)
  - `/HerSpace/VisitBriefs/` (generated 1-page OB-GYN visit preparation briefs uploaded by HerSpace)
  - `/HerSpace/CareExports/` (optional periodic cycle/pregnancy summaries)
- **Box API Endpoints via Gateway:**
  - List folder items: `GET /2.0/folders/:folder_id/items`
  - Download file content: `GET /2.0/files/:file_id/content`
  - Create folder: `POST /2.0/folders`
  - Upload file (`multipart/form-data`, `<= 50 MiB`): `POST /api/2.0/files/content` (or upload host
    path mapped by Fly Box Connector; to be verified during the live connector check and abstracted behind
    `BoxConnectorAdapter`).

### 3.3 Deepgram Connector Contract

- **Verified Capabilities:**
  - Speech-to-Text (prerecorded): `POST /v1/listen?model=nova-3&smart_format=true&punctuate=true`
    accepting recorded browser audio (`audio/webm`, `audio/mp4`, `audio/wav`, `< 10 MiB` enforced by
    HerSpace, well under Deepgram's `32 MB` / `120 s` limit).
  - Text-to-Speech (HTTP buffered): `POST /v1/speak?model=aura-2-thalia-en` (or configurable warm
    voice model via `HERSPACE_DEEPGRAM_TTS_MODEL`), returning `audio/mpeg` streamed to the phone
    audio player.
  - Note: WebSocket realtime Voice Agent is NOT supported by the Deepgram Sprites Connector;
    HerSpace uses a fast, crisp **Hold-to-Talk -> Prerecorded `/v1/listen` -> Companion Reply ->
    HTTP `/v1/speak`** loop that works reliably on iOS Safari, Android Chrome, and desktop browsers.

### 3.4 Pinecone Connector Contract

- **Verified Capabilities:**
  - Header `X-Pinecone-Api-Version: 2026-10` for document indexes (or `2025-10` for standard vector
    indexes).
  - Default `HERSPACE_PINECONE_INDEX_KIND=documents` uses an integrated embedding field `text`,
    with `POST /indexes/<index>/namespaces/user:<profile_id>/documents/upsert` and
    `POST /indexes/<index>/namespaces/user:<profile_id>/documents/search`.
  - Set `HERSPACE_PINECONE_INDEX_KIND=vectors` for a compatible standard vector index.
    `POST /embed` uses `llama-text-embed-v2`. Both `POST /indexes/<index>/vectors/upsert` and
    `POST /indexes/<index>/query` carry `namespace: user:<profile_id>` in the request body.
  - Note: Index deletion is blocked in the connector; HerSpace creates/uses a single dedicated
    index (`herspace-memory`) and namespaces memories cleanly by profile and memory kind
    (`symptom_episode`, `relief_outcome`, `lab_finding`, `pregnancy_note`, `conversation_summary`).

### 3.5 LLM Provider Connector Contract

- Routed through Fly's built-in **OpenRouter**, **Anthropic**, **OpenAI**, or **Google Gemini**
  Sprites Connector (`HERSPACE_LLM_PROVIDER`, `HERSPACE_LLM_CONN_ID`, `HERSPACE_LLM_MODEL`), so
  model keys never enter the Sprite.
- Structured JSON + warm conversational response generation with deterministic fallback synthesis
  when running offline/in CI tests.

### 3.6 WorkOS Integration (Optional Partner Track)

- WorkOS is optional and can be integrated in two ways:
  1. **Custom API Connector** (wrapping WorkOS Audit Logs / User Management HTTP API through the
     Sprites gateway) when `HERSPACE_WORKOS_CONN_ID` is configured; and/or
  2. **WorkOS AuthKit** sign-in gate for private personal vault access (with a clean 1-click
     signed-out judge preview mode so evaluators can test every screen without creating an account).

---

## 4. Core Domain Models & Deterministic Logic

### 4.1 Durable SQLite Schema (`/data/herspace.db`)

All state persists on the Sprite's durable root disk in SQLite (WAL mode enabled). Set
`HERSPACE_DB_PATH=/data/herspace.db` on the Sprite. Local development defaults to
`./data/herspace.db`. Tables use strict types, ISO dates and UTC timestamps.

1. `profile`:
   - `id`, `display_name`, `mode` (`'cycle' | 'pregnancy'`), `timezone`, `average_cycle_length`
     (default `28`), `average_period_length` (default `5`), `last_period_start` (ISO date),
     `lmp_date` (for pregnancy calculation), `due_date` (ISO date), `voice_enabled` (`0 | 1`),
     `quiet_hours_start`, `quiet_hours_end`, `created_at`, `updated_at`.
2. `cycle_periods`:
   - `id`, `profile_id`, `start_date`, `end_date`, `flow_intensity` (`'spotting' | 'light' | 'medium' | 'heavy'`),
     `notes`, `created_at`.
3. `daily_logs`:
   - `id`, `profile_id`, `log_date`, `mood` (`'calm' | 'happy' | 'sensitive' | 'anxious' | 'low' | 'exhausted'`),
     `energy_level` (`1..5`), `pain_level` (`0..10`), `sleep_hours`, `hydration_glasses`,
     `symptoms_json` (array of structured tags: `cramps`, `lower_back_pain`, `bloating`, `headache`,
     `fatigue`, `nausea`, `tender_breasts`, `brain_fog`, `insomnia`, `heartburn`, `swelling`),
     `fetal_kicks` (nullable int, Pregnancy Mode), `free_text`, `created_at`.
4. `relief_sessions`:
   - `id`, `profile_id`, `activity_id`, `activity_title`, `phase_or_trimester`, `started_at`,
     `completed_at`, `pain_before`, `pain_after`, `helped` (`-1 | 0 | 1`), `notes`.
5. `conversations`:
   - `id`, `profile_id`, `role` (`'user' | 'companion'`), `input_mode` (`'text' | 'voice'`),
     `transcript`, `reply_text`, `audio_available`, `safety_level` (`'normal' | 'caution' | 'urgent'`),
     `cited_memory_ids_json`, `cited_record_ids_json`, `suggested_activities_json`, `created_at`.
6. `medical_records`:
   - `id`, `profile_id`, `box_file_id`, `filename`, `record_kind` (`'lab_panel' | 'ultrasound' | 'prescription' | 'visit_brief' | 'other'`),
     `recorded_date`, `extracted_text`, `biomarkers_json` (array of `{ name, value, unit, flag }`),
     `summary`, `pinecone_synced` (`0 | 1`), `created_at`.
7. `reminders`:
   - `id`, `profile_id`, `kind` (`'period_upcoming' | 'hydration' | 'relief_checkin' | 'prenatal_vitamin' | 'appointment_prep' | 'gentle_checkin'`),
     `title`, `message`, `due_at`, `status` (`'scheduled' | 'delivered' | 'acknowledged' | 'snoozed'`),
     `created_at`, `delivered_at`.
8. `connector_traces`:
   - `id`, `provider` (`'box' | 'deepgram' | 'pinecone' | 'llm' | 'workos'`), `method`,
     `gateway_path` (redacted of any sensitive payloads), `status_code`, `latency_ms`,
     `outcome` (`'ok' | 'blocked_by_gateway' | 'error' | 'preview_mock'`), `note`, `created_at`.

### 4.2 Cycle Phase & Prediction Engine (`src/domain/cycle.ts`)

- Computes rolling personalized `cycleLength` from the last up to 6 logged `cycle_periods`
  (clamped to `21..45` days; falls back to `profile.average_cycle_length`).
- Computes current `cycleDay` (1-indexed), `phase`:
  - `menstrual`: days `1 .. periodLength`
  - `follicular`: days `periodLength + 1 .. ovulationDay - 3`
  - `ovulatory`: days `ovulationDay - 2 .. ovulationDay + 1` (where `ovulationDay = cycleLength - 14`)
  - `luteal`: days `ovulationDay + 2 .. cycleLength`
- Outputs deterministic `nextPeriodDate`, `daysUntilNextPeriod`, `fertileWindow` (`start..end`),
  and plain-English phase context (energy expectations, hydration/iron/magnesium focus, gentle
  self-care cues).

### 4.3 Pregnancy Mode Engine (`src/domain/pregnancy.ts`)

- Computes `gestationalDays`, `gestationalWeeks` (`1..42`), `remainderDays` (`0..6`), `trimester`
  (`1` = weeks 1..13, `2` = weeks 14..27, `3` = weeks 28..42), `estimatedDueDate` (from `due_date`
  or `lmp_date + 280 days`), and curated weekly milestone metadata (size comparison, body changes,
  trimester-safe comfort activities, OB-GYN visit checklist prompts).
- Enforces **trimester safety filtering** on the Relief Activity Catalog: activities marked
  `pregnancySafe: false` (for example, deep belly heat directly on the abdomen, prone belly
  stretches, intense twisting poses) are **deterministically excluded** in Pregnancy Mode and
  replaced with trimester-safe alternatives (warm foot soak, side-lying hip release, prenatal cat-cow,
  guided paced breathing, elevated legs rest).

### 4.4 Clinical Safety Guardrail Classifier (`src/domain/safety.ts`)

Deterministic pre- and post-check running on every user message, voice transcript, and symptom log:

- **`urgent` triggers (non-exhaustive, deterministic regex + structured symptom rules):**
  - During Pregnancy Mode: vaginal bleeding / spotting with cramping, severe one-sided abdominal
    pain, sudden severe headache + vision blur/spots + sudden face/hand swelling (preeclampsia red
    flags), fluid leaking / water breaking before 37 weeks, noticeably decreased fetal movement,
    high fever (`>= 38 C / 100.4 F`), chest pain, shortness of breath, fainting.
  - Any Mode: passing out / fainting, soaking through a pad/tampon every hour for 2+ hours,
    suicidal/self-harm ideation, sudden severe chest or pelvic pain.
  - **Mandatory Behavior on `urgent`:** Emit a high-clarity urgent care banner advising immediate
    contact with an OB-GYN, midwife, or local emergency services, log the safety classification,
    and suppress casual "just try tea/stretching" dismissal.
- **`caution` triggers:** persistent pain `>= 8/10`, missed period + positive test mention, new
  recurring dizziness, abnormal lab flags (`low ferritin`, `low hemoglobin`, `elevated TSH`).
  Companion offers gentle comfort AND recommends raising the finding at her next doctor visit
  (automatically offering to add it to her Box OB-GYN Visit Brief).
- **Non-diagnostic invariant:** Never output medication dosages or medical diagnoses; always frame
  patterns as personal observations to discuss with a clinician.

### 4.5 Proactive Real-Time Scheduler & SSE Stream (`src/domain/scheduler.ts`)

- Persistent background ticker inside the Sprite + HTTP wake endpoint (`POST /api/cron/tick`,
  callable by Fly scheduled automation) that evaluates:
  1. Upcoming period window (`2 days before` predicted start -> warm prep notification).
  2. Logged high pain (`pain_level >= 6` -> schedules a gentle 2-hour check-in asking if the relief
     activity helped and logging the outcome into SQLite + Pinecone).
  3. Pregnancy weekly milestone transition (`Week N` welcome card + OB-GYN prep nudge).
  4. Daily hydration / prenatal vitamin / rest check-ins respecting `quiet_hours`.
- Pushes live updates immediately to connected phone browsers via **Server-Sent Events**
  (`GET /api/events`) plus optional browser Notification API alerts when granted.

---

## 5. HTTP API Contract

All API routes live under `/api/*`. The Sprite service defaults to `0.0.0.0:8080`. The development launcher sets `HERSPACE_BIND_HOST=127.0.0.1` to keep the unauthenticated preview on the local computer.

| Method & Path                       | Purpose                                                                                                                                                                                                                                                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/health`                   | Liveness check, Sprite hostname/ID, uptime, durable DB path, connector mode (`live` vs `preview`)                                                                                                                                                                              |
| `GET /api/state`                    | Hydrates full dashboard: profile, computed cycle/pregnancy summary, today's log, active reminders, recent relief sessions, medical records, curated suggestions                                                                                                                |
| `PATCH /api/profile`                | Update display name, mode (`cycle` <-> `pregnancy`), cycle dates, due date/LMP, quiet hours, voice preference                                                                                                                                                                  |
| `POST /api/periods`                 | Log a period start/end and flow intensity; recalculates personalized cycle predictions                                                                                                                                                                                         |
| `POST /api/logs`                    | Log daily mood, energy, pain, sleep, hydration, symptoms, fetal kicks, and notes; runs safety classifier + Pinecone memory upsert + schedules proactive check-in if needed                                                                                                     |
| `POST /api/companion/chat`          | Text turn with HerSpace friend; retrieves Pinecone memories + Box lab summaries, runs clinical safety guardrails, generates warm reply + relief cards + optional Deepgram TTS audio bytes                                                                                      |
| `POST /api/companion/voice`         | Accepts recorded audio (`multipart/form-data`, `< 10 MiB`), transcribes via Deepgram `/v1/listen`, runs companion turn, synthesizes spoken reply via Deepgram `/v1/speak`, returns `{ transcript, replyText, audioBase64, safetyLevel, suggestedActivities, memoryCitations }` |
| `GET /api/relief/catalog`           | Returns phase-aware or pregnancy-safe relief activities ranked by past effectiveness from `relief_sessions` & Pinecone                                                                                                                                                         |
| `POST /api/relief/sessions`         | Start or complete a relief activity session (recording `pain_before`, `pain_after`, `helped`) and sync outcome to Pinecone                                                                                                                                                     |
| `GET /api/vault/records`            | List medical records and biomarkers. With `?id=<record-id>`, return the active profile's stored `{ text }` for that record                                                                                                                                                     |
| `POST /api/vault/sync`              | Sync records and visit briefs from Box, parse records locally, store in SQLite, and upsert findings into Pinecone. Each visit brief pair appears once and is excluded from lab extraction and indexing                                                                         |
| `POST /api/vault/upload`            | Uploads a user-provided lab PDF or note (`<= 50 MiB`) to Box via the Box Connector, parses immediately, and indexes into Pinecone                                                                                                                                              |
| `POST /api/vault/visit-brief`       | Compiles a clean 1-page **"Next OB-GYN Visit Brief"** (Markdown + PDF) combining 60-day cycle/pregnancy trends, top symptoms, effective relief routines, and extracted lab flags, and uploads it to Box `/HerSpace/VisitBriefs/`                                               |
| `GET /api/events`                   | Server-Sent Events (SSE) stream delivering real-time reminders, proactive nudges, and vault sync updates                                                                                                                                                                       |
| `POST /api/reminders/:id/ack`       | Acknowledge or snooze a reminder                                                                                                                                                                                                                                               |
| `POST /api/cron/tick`               | Idempotent scheduler tick invoked by Fly scheduled wake-up or manual demo trigger ("Simulate Real-Time Check-In")                                                                                                                                                              |
| `POST /api/demo/load-persona`       | Loads a rich, realistic pre-built persona (`Amara — Cycle Mode` or `Nadia — Week 18 Pregnancy Mode`) with 3 months of cycle history, sample OB-GYN lab PDF biomarkers, and past relief memory so judges experience deep personalization in 10 seconds                          |
| `GET /api/sprite/inspect`           | Powers the discreet **`Inspect Sprite`** judge drawer: Sprite hostname/region, SQLite durable disk stats, **runtime key-name audit** of `process.env`, active connector IDs, and the last 40 `connector_traces`                                                                |
| `POST /api/sprite/verify-box-guard` | Executes a safe non-destructive verification probe against the Box Connector testing gateway refusal of `DELETE` on the fixed non-file ID 0                                                                                                                                    |

---

### 5.1 Request fields and preview behavior

- JSON profile and period bodies use the field names in the schema. Logs accept `symptoms` as a string array and a separate `free_text` field. Movement counts are increments. Movement-only logs preserve the most recent check-in for the day.
- Send `{ text }` for chat or multipart field `audio` for voice. Optional `previewTranscript` is only used for an explicit sample in preview. Responses carry `audioType`, `audioBase64`, `safety`, `memoryCitations` and `recordCitations`. Urgent turns suppress audio generation, external recall and routine care suggestions.
- Begin a relief session with `{ action: "start", activity_id, pain_before }`. Complete it with `{ action: "complete", id, pain_after, helped, notes? }`.
- Upload documents as multipart field `file`. Only searchable PDFs and UTF-8 Markdown or text files are accepted. Generated briefs return `record`, `markdown` and `pdfBase64`.
- The acknowledgement body is empty or contains `snoozeMinutes`. A normal tick is idempotent. Demo-only `{ simulate: true }` sends an explicit check-in immediately.
- Demo mode selects `{ persona: "amara" | "nadia" }` with a same-site cookie. It defaults on for preview and off for live service. Keep public demos isolated from personal databases and provider accounts.
- The optional WorkOS custom API connector targets the WorkOS API. Audit events omit medical details. Private access checks an AuthKit session supplied by a trusted sign-in front end against the configured client, owner and organization.
- Preview traces always use `preview_mock`, even when a refusal is simulated. A preview cannot verify live Box policy.

## 6. Frontend Structure (`www/`)

Mobile-first phone companion (works natively at `375px` to `430px` mobile viewports and centers cleanly
in an optional tactile phone frame on desktop viewports, with a clean side context rail on wide
screens):

- **4 Bottom-Dock Tabs:**
  1. **`Today`:** Hero Cycle Phase Ring (or Pregnancy Week Ring), real-time proactive nudge card,
     1-tap symptom/mood/pain quick check-in, and personalized today's care activities.
  2. **`Friend`:** Warm conversational thread with **Hold-to-Talk Voice (`Deepgram`)** + text input,
     live audio waveform + spoken reply playback, inline relief cards, memory citation pills
     (_"Remembered from October · Based on Nov Lab PDF"_), and urgent safety escalation card when
     triggered.
  3. **`Care`:** Curated phase-matched / trimester-safe pain-relief & lifestyle activity studio with
     interactive countdown timers (e.g., 10-min heat wrap, 4-7-8 breathing pacer, 5-min lower-back
     release) that capture `pain_before -> pain_after` feedback into Pinecone body memory.
  4. **`Vault`:** Private Box Medical Vault (synced lab panels, extracted biomarker pills, 1-tap
     PDF upload, 1-tap **"Generate OB-GYN Visit Brief to Box"**) + **Cycle / Pregnancy Mode Switch**.
- **Header Utilities:** Subtle **Light / Evening Dark** theme toggle + discreet **`Inspect Sprite`**
  judge button opening the zero-key & live Connector trace drawer.

---

## 7. Testing, Verification & Quality Gates

- **Deterministic `make ci` (zero network, zero live API keys):**
  - Unit tests covering cycle phase math, irregular cycles, pregnancy week/trimester math,
    trimester-unsafe relief exclusion, clinical safety red-flag escalation, PDF biomarker extraction,
    SQLite persistence across restarts, scheduler idempotency, and zero-key `env` auditor.
  - Integration tests using injectable mock adapters for `Box`, `Deepgram`, `Pinecone`, `LLM`, and
    `WorkOS` exercising the full `/api/*` surface including `/api/companion/voice`, `/api/vault/sync`,
    `/api/vault/visit-brief`, and `/api/events` SSE delivery.
  - Frontend typecheck, Prettier check, and Vite production build.
- **Browser & Accessibility Verification (`scripts/check-browser.mjs`):**
  - Headless Chrome verification at `375x812` (mobile) and `1440x900` (desktop) in both **Light**
    and **Evening Dark** themes, checking zero console errors, zero horizontal overflow, Cycle <->
    Pregnancy toggle, Voice Friend panel, Vault brief generation, and `Inspect Sprite` drawer.
- **Live Sprite Verification (`make sprite-check`, requires explicit approval):**
  - Verifies real deployed Fly Sprite URL, durable SQLite survival across Sprite sleep/wake, real
    zero-key `process.env` audit, live Box read/upload + gateway-blocked `DELETE` trace, live
    Deepgram `/v1/listen` + `/v1/speak`, and live Pinecone upsert/query.
