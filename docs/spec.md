# HerSpace product and technical specification

**Product goal.** A woman can start a private check-in on her own phone, learn what has helped her before and take a concise, accurate history to her next appointment. She controls what she records, what she shares and when reminders stop.

**How to read this document.** These are the requirements for release. The [README](../README.md) describes the current build. The [installed debug builds](mobile.md), browser companion and Node service run with preview data. The local build separates the public site at `/` from the companion at `/app`. The browser uses same-origin requests. The [access service](access.md) exercises enrollment and recovery with fictional identities on loopback. Managed signup, signed mobile releases and live provider verification still need delivery. A working preview is evidence only for the paths it exercises.

[First use](#1-product-experience) · [Access](#2-architecture-and-access) · [Providers](#3-runtime-and-provider-contracts) · [Clinical safety](#44-clinical-safety) · [API](#5-http-api-contract) · [Web](#6-website-and-companion) · [Mobile](#7-native-mobile-apps) · [Release checks](#8-release-evidence)

**Build isolation.** The [build guide](mobile.md#build-a-local-copy) identifies the separate client and service targets. Personal storage carries a distinct SQLite application ID and an immutable association between the opaque owner and environment in `owner_binding`. Reject an unassigned or mismatched file before migration. Never turn a development database into an owner's workspace.

**Managed sign-in.** [Service configuration and return links](managed.md) document `POST /api/identity/start`, the system browser handoff and callback, and `POST /api/identity/complete` or `POST /api/identity/cancel`. The access registry stores expiring attempts separately from the personal database. A returned verification is bound to the initiating client, verified subject, organization, purpose and operation.

**Provisioning records.** The [allocation ledger](managed.md#owner-provisioning) keeps opaque ownership, job identity, one budget reservation and measured usage outside the owner volume. The managed start and status endpoints require the verification header and operation UUID. Under uncertain creation, retain the original identity and reconcile that resource before any further action.

**Personal service authorization.** The [personal runtime](managed.md#personal-runtime) pins the verification authorities, assigned service and operating term in `service_authority`. The runtime records expiring single-use request identifiers in `used_requests` and revoked session identifiers in `invalidated_sessions`. Check owner, device, active session, target and request content before personal work. The scheduler has a separate signing authority. `GET /api/health` discloses only liveness and mode.

**Private routing.** The [managed router](managed.md#private-routing) verifies each client against `managed_devices` and its existing assignment. A private binding probe precedes any personal request. The assigned service prepares device-scoped exports in its own `exports` ledger. No client may choose the routing URL. Terminate in-progress transfers when access ends.

**Device register.** A ready owner may obtain a short-lived pairing bound to the same verification operation. [Device sessions](managed.md#device-sessions) use a digest-only pairing record in `managed_pairings`, credential rotation history in `retired_credentials` and durable cancellation work in `session_revocations`. Check active access before showing protected content after backgrounding.

**Entry capabilities.** [Personal entry](managed.md#personal-entry) uses a validated `GET /api/session` response. A signed-out offer distinguishes new reservations from existing-account access. Show personal setup only after confirming the same device, scope and live owner state.

**Operation evidence.** [Service status](managed.md#service-status) adds owner-scoped job and transfer evidence in SQLite schema 10. `GET /api/operations/:id` returns authorized metadata for a particular operation. No HTTP acknowledgment can stand in for an independently reconciled destination receipt.

**Sensitive operations.** [Fresh verification](managed.md#sensitive-actions) binds the owner and action to the device, operation and reviewed choices. Managed clients can re-read a selected record through `GET /api/history/entry/:id`. A separately verified receipt or retry works without an active device after closure. Only the trusted service may request private removal control.

**Returning without the original device.** [Account recovery](managed.md#recovering-access) distinguishes expired devices from revoked ones, including after local credential removal. A verified closed account receives `unavailable` with reason `closed`. Only a separately authorized status request can retrieve its removal receipt.

**Scheduled preparation.** SQLite schema 11 adds [wake policy, observations and occurrence leases](managed.md#scheduled-preparation). The owner command runs against real time. Preparation and device delivery have separate evidence.

**Partner authorization.** [Reviewed connection assignments](managed.md#reviewed-connection-assignments) bind Fly access policy, owner, runtime, purpose, version and recipient. Enabling live sharing also requires the current `approval` value from `GET /api/consents`. A changed disclosure must be reviewed again.

**Optional audit.** SQLite schema 12 retains content-free event evidence. The [audit contract](managed.md#optional-activity-audit) separates creation, provider response and independent receipt through `POST /api/integrations/workos/audit`. An owner may decline or withdraw audit and still sign in.

`PUT /api/profile/setup` accepts `declineSharing: true` to record seven declines alongside the first-use receipt. Omission leaves the decisions unchanged. An existing grant requires separate review.

SQLite schema 13 stores the current unread safety action independently of conversation history. `GET /api/state` includes `safetyNotice` or `null`. `POST /api/safety/read` accepts its opaque `id` and returns `{id, read: true}` or a conflict for superseded guidance. A failed urgent transcript save can include `urgentAction` to select bundled wording. See the [safety register](clinical-safety.md).

SQLite schema 13 stores the current unread safety action independently of conversation history. `GET /api/state` includes `safetyNotice` or `null`. `POST /api/safety/read` accepts its opaque `id` and returns `{id, read: true}` or a conflict for superseded guidance. A failed urgent transcript save can include `urgentAction` to select bundled wording. See the [safety register](clinical-safety.md).

## 1. Product experience

### 1.1 Three ways to use HerSpace

| Surface                           | What opens                                           | What a person can do                                                                                                                     |
| --------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Public website                    | `/`, `/how-it-works`, `/privacy`, `/download`        | Explore a fictional example, understand data use and choose a supported installation.                                                    |
| Web companion                     | `/app` in a mobile or desktop browser                | Start privately, return to an account or choose an isolated sample. A signed-in owner can track, review, correct and export her history. |
| Installed iPhone and Android apps | The bundled companion, opening directly into the app | Use the same four tabs with device unlock, protected offline check-ins, scheduled reminders, recording, playback and optional haptics.   |

The installed apps use [Capacitor 9](https://capacitorjs.com/docs) to package the React interface with iOS and Android projects. Swift and Kotlin implement platform integrations. The bundle must work without downloading the website at launch.

### 1.2 First use, return and recovery

1. **Start privately** is the primary choice. Show what is stored, the operating cost to the user, available service period and how to leave. The initial managed pilot is operator-funded within an approved capacity. Never start paid usage for the user implicitly. When capacity is exhausted offer a retry or a clearly labeled sample.
2. Verify the owner through a managed identity service. Provision one private environment automatically or resume an existing one. Show progress, safe retry and a support reference on failure. No Fly account, developer tools, provider key or pasted URL is part of normal setup. Until a private destination is confirmed, collect no health input.
3. Ask for preferred name, time zone and tracking preferences. Let the user skip uncertain dates and go straight to a quick check-in. Show estimates only when sufficient dates exist. Ask for microphone, notifications, optional providers and device lock separately when useful. Declining all optional integrations still permits check-ins, history, safety guidance and locally computed summaries.
4. **Reconnect my account** verifies identity again, opens the same history and lists paired devices with last use and a revoke action. Recovery must work without the old phone. Explain that unsynced entries on a lost device cannot be recovered from the server.
5. **Explore a sample** is an explicit alternative. Amara and Nadia are fictional. Preserve a persistent sample label, reset and exit. A public sample accepts preset interactions only, including prepared voice and document examples. No personal typing, recording or uploads, no sample-to-owner migration and no fallback to a demo on authentication or network failure. A local development preview may accept synthetic test input.

A returning owner lands on **Today** after any required unlock. Display the last successful sync time and a separate state for each pending or failed action. Show urgent guidance ahead of routine activities. From History, the owner can open a prior check-in, correct it and see the impact on estimates, suggested care and the next visit brief.

## 2. Architecture and access

```text
Public site and sample ── fictional data only, separate storage and provider grants

Web /app ──────────┐                     Identity and provisioning service
iOS / Android ─────┴─ authenticated HTTPS ── owner and device binding
                                             │
                                  Private route for that owner
                                             │
                                  Dedicated Fly.io Sprite
                                    Node 24+ ESM, SQLite
                                  API, events, safety, timers
                                             │
                                Sprites Connectors, by consent
                          Box · Deepgram · Pinecone · LLM · optional WorkOS
```

### 2.1 Ownership and isolation

- Separate the public origin and sample environment from personal storage, connector grants, caches, event streams, telemetry and downloads. Personal data belongs to one dedicated Sprite. Never clone a seeded or previously used environment for another person.
- The managed service keeps the minimum identity, device, billing status and owner-to-Sprite mapping required for access. An authenticated routing service can forward the request to the owner's private service. Do not persist clinical payloads there or include them in access logs. Provisioning privileges stay outside the phone, front end and personal Sprite. Never hand an organization credential to an end user.
- Enforce a single binding per verified owner. Provisioning is resumable and idempotent. Repeated taps, partial failures or a second phone cannot allocate a second billable environment. Block personal access until the owner mapping, tenant isolation, schema and service readiness are confirmed. Surface service interruptions and allow recovery without support staff reading records.
- **Owner authorization is mandatory.** WorkOS is one optional implementation. Require verified owner and current device session on all personal reads, writes, exports, streams and downloads. Derive scope on the server. Enforce revocation on active streams and future requests. Service access, CORS and a phone unlock each have separate jobs. Check [Fly service visibility](https://docs.fly.io/sprites/concepts/services) and [OWASP mobile authentication](https://mas.owasp.org/MASVS/controls/MASVS-AUTH-1/).
- Web uses secure, HttpOnly, same-site owner sessions with request-origin and anti-forgery checks. Native uses the platform browser for sign-in and device-protected session storage. Refresh and expire sessions explicitly. Use an authenticated stream transport on native. Never place session material in URLs. Reverify the owner for device removal, export, endpoint changes or account closure.
- An optional advanced pairing flow may accept a verified HTTPS Sprite endpoint after confirming the intended owner. Disconnect and clear the previous scope before switching. Never redirect a pending write to a different endpoint, profile or account.

### 2.2 What happens to data

| Location              | Purpose and control                                                                                                                                                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phone                 | Only the protected working set and pending entries described in §7. Clear accepted drafts, temporary recordings, notifications and session material at the specified lifecycle boundaries.                                                                                            |
| Personal Sprite       | Source of truth for entries, consent, corrections, reminders and visit preparation. Retain history until the owner removes it or closes her account. Keep recovery copies encrypted and access restricted.                                                                            |
| Optional provider     | Explain the named recipient, fields, purpose, retention and consequences of refusal before sending data. Ask separately for Box, voice, semantic memory and model assistance. Separate document storage approval from permission to use document content for memory or model context. |
| Support and analytics | Give an opaque reference for a failed action. Exclude clinical text, filenames, transcripts, audio, identifiers in URLs, tokens, provider responses and screenshots of personal records. No ad tracking or sale of health information.                                                |

Record a versioned grant for each purpose with issue and withdrawal times. Start optional sharing off. Recheck consent before every outbound operation, including retries. Withdrawal cancels pending transfers, blocks further reads and recall, and offers removal of previously shared derivatives. Give explicit options for data already sent. Never silently backfill history after opt-in. After withdrawal, permit only separately authorized cleanup of existing copies, with no new health content sent.

The [purpose contract](access.md#optional-sharing) defines each decision, provider availability and the separate permission to send reviewed results. Each request uses the grants in effect at its start and rechecks their identifiers before each transfer. Regranting a withdrawn purpose cannot revive older work.

**Export and removal.** Provide an in-app export in readable and machine-readable formats with dates, units, source references and corrections. Separate confirmed removal of an entry, disconnection of a provider and closure of the account. Show affected devices, external copies and the limits of remote erasure before confirmation. A durable job reports per-destination progress, failures and retry options. Account closure immediately ends sessions, stops reminders and ordinary processing, and provides a separate verified way to check progress.

**Pilot retention targets.** Delete active server-side HerSpace copies within 24 hours of confirmation and expire recovery copies within 30 days. Exports expire after 24 hours or first successful retrieval. Apply deletion records before restored data can be read. User-downloaded files and Box originals remain under the user's control. Provider-specific retention and deletion mechanisms must be verified and disclosed before enabling the corresponding feature. Report unresolved copies honestly. A removal receipt may contain status and dates only. Explain separately when an offline device can clear its local state (§7.2). Validate these targets with privacy and operations reviewers before a personal pilot.

## 3. Runtime and provider contracts

### 3.1 Sprite runtime

The persistent Node.js 24+ TypeScript service serves the API and server-sent events (SSE), runs the scheduler and parses documents locally. Use SQLite WAL at `/data/herspace.db` on the Sprite. The managed rehearsal uses `./data/herspace.db-access/`. The editable developer example uses `./data/herspace.db` and `HERSPACE_BIND_HOST=127.0.0.1`. The Sprite listens on `0.0.0.0` at `PORT` or `8080` and registers with `sprite-env service register http --port 8080 --protocol http -- npm start`. Run the scheduler while awake and on an authorized wake trigger. Verify sleep, wake, restart and restore separately.

All external provider calls from the Sprite flow through the injectable `SpritesConnectorClient`. The [Fly connector catalog](https://fly.io/sprites/ecosystem/) defines the supported operations. Provider keys and OAuth credentials stay outside the Sprite, app bundles, logs and source. Restrict each connection to its intended environment. An environment variable name check cannot certify all storage or previous configurations.

- Gateway path `<gateway_base>/<provider>/<connection_id>/<provider_path>`. Use `http://sprite.internal/v1/gateway` for Sprites 2 and `https://api.sprites.dev/v1/gateway` for the legacy `HERSPACE_GATEWAY_BASE_URL` option.
- Configure only non-secret settings such as `HERSPACE_BOX_CONN_ID`, `HERSPACE_DEEPGRAM_CONN_ID`, `HERSPACE_PINECONE_CONN_ID`, `HERSPACE_LLM_CONN_ID` and optional `HERSPACE_WORKOS_CONN_ID`. Distinguish service mode (`preview` or `live`) from availability and consent for each provider. A missing optional provider disables its feature with an explanation. A personal deployment without owner enforcement must refuse startup.
- Local installed debug builds use a separate loopback service. In the [access contract](access.md), native pairing and renewal return a device token. The app keeps the session in device-protected storage and presents it as a bearer for ordinary requests and streams.
- Allow the configured web origin and the exact Capacitor origins used by the signed builds, normally `capacitor://localhost` and `https://localhost`. Allow `http://localhost` only for an explicitly configured development build. Handle preflight, authenticated fetch and event reconnection consistently. Preserve same-origin restrictions for other browser traffic.

### 3.2 Box

**Account and folders.** [Personal Box connection](managed.md#personal-box-connection) adds a separate browser grant and device-bound confirmation before file permission. The gateway supplies only reviewed owner assignments. The owner verifies numeric folder IDs, ownership, parent chain, active status and private access. A different account is refused. Changing the grant requires a new selection.

SQLite schema 18 adds `box_locations` for the current approved folder IDs and `box_sources` for immutable account, folder, file, version, filename, modification time, byte count, SHA-256, consent reference and capture time. Mark replaced sources with the observation time and stop relying on the earlier review. No change to the original file.

The connector's `root_readwrite` grant extends beyond the folders HerSpace uses. Explain that scope on connection. Restrict the app to `/HerSpace/Records/` for source files, `/HerSpace/VisitBriefs/` for PDF and Markdown pairs and optional `/HerSpace/CareExports/` for requested exports. A reconnect must re-establish the same owner and Box account.

Uploads including multipart overhead must fit 50 MiB. No chunked upload. Downloads are limited to 64 MiB per response. Use bounded ranges when supported or explain the size limit. The connector blocks deletion, sharing changes and account administration. A verification request may target only the fixed non-file ID `0`. Show `blocked_by_gateway` only for a confirmed live gateway refusal of that operation. A generic failure proves nothing about the policy. Explain how to delete originals in Box and prevent removed references from reappearing on the next sync.

### 3.3 Deepgram

Use recorded voice turns under 10 MiB sent to `POST /v1/listen?model=nova-3&smart_format=true&punctuate=true`. Negotiate WebM, MP4 or WAV. Normalize audio/m4a and audio/x-m4a to audio/mp4. Confirm capture and playback on a physical iPhone before claiming device support. The connector limit is 32 MB with a 120-second upstream timeout. Synthesize permitted replies through `POST /v1/speak?model=aura-2-thalia-en` or `HERSPACE_DEEPGRAM_TTS_MODEL` and play buffered MPEG audio. Use a short-lived recording in memory. Discard it on completion, cancel, interruption or failure. Explain provider processing before first use. The connector supports prerecorded HTTP turns. Stopping a capture opens an unsent review. Never send from a timer, an interruption or the stop gesture alone. Record only the sources used by the final response and show their original dates. Any future hands-free experience requires explicit start, stop, visible listening state and a tested foreground-only turn boundary.

### 3.4 Pinecone

Use a dedicated per-owner index or a globally unique server-assigned owner namespace. `user:<profile_id>` is safe only when that identifier is unique within the index. A local `owner` ID can repeat across Sprites. Scope every upsert, query and removal to the verified owner and source revision. The `herspace-memory` index supports `symptom_episode`, `relief_outcome`, `lab_finding`, `pregnancy_note` and `conversation_summary`. Document indexes use `X-Pinecone-Api-Version: 2026-10` and vector indexes use `2025-10`. HerSpace never deletes an index. Filter removed, superseded or withdrawn records before displaying or using them, even while cleanup is pending.

### 3.5 Language model

Use `HERSPACE_LLM_PROVIDER` and `HERSPACE_LLM_MODEL` with OpenRouter, Anthropic, OpenAI or Google Gemini through the gateway. Send minimum consented context. Constrain output to vetted responses and eligible activities. Validate the result locally and use safe deterministic wording on invalid or unavailable responses. Never forward raw files or a full health history.

### 3.6 Identity and audit

A trusted sign-in front end can use WorkOS AuthKit with issuer, client, expiry, owner and organization validation. Optional WorkOS Audit Logs use a scoped custom API connector and metadata-only events. Authentication and account lifecycle must still work with an equivalent selected identity service when this integration is absent. Test the full sign-in and recovery path before describing personal access as available.

## 4. Health records and deterministic behavior

### 4.1 Durable SQLite schema

The original eight tables form the migration baseline. Migrate existing databases in a transaction, keep stable identifiers and relationships, and test a restored copy before rollout.

1. `profile`: `id`, `display_name`, `mode` (`'cycle' | 'pregnancy'`), `timezone`,
   `average_cycle_length` (default `28`), `average_period_length` (default `5`),
   `last_period_start`, `lmp_date`, `due_date`, `voice_enabled`, `quiet_hours_start`,
   `quiet_hours_end`, `created_at`, `updated_at`.
2. `cycle_periods`: `id`, `profile_id`, `start_date`, `end_date`, `flow_intensity`
   (`'spotting' | 'light' | 'medium' | 'heavy'`), `notes`, `created_at`.
3. `daily_logs`: `id`, `profile_id`, `log_date`, `mood` (`'calm' | 'happy' | 'sensitive' | 'anxious'
| 'low' | 'exhausted'`), `energy_level` (`1..5`), `pain_level` (`0..10`), `sleep_hours`,
   `hydration_glasses`, `symptoms_json`, `declined_json`, `cravings`, `fetal_kicks` (nullable int, Pregnancy Mode), `free_text`,
   `created_at`.
4. `relief_sessions`: `id`, `profile_id`, `activity_id`, `activity_title`, `phase_or_trimester`,
   `started_at`, `completed_at`, `pain_before`, `pain_after`, `helped` (`-1 | 0 | 1`), `notes`.
5. `conversations`: `id`, `profile_id`, `role` (`'user' | 'companion'`), `input_mode`
   (`'text' | 'voice'`), `transcript`, `reply_text`, `audio_available`, `safety_level`
   (`'normal' | 'caution' | 'urgent'`), `cited_memory_ids_json`, `cited_record_ids_json`,
   `suggested_activities_json`, `created_at`.
6. `medical_records`: `id`, `profile_id`, `box_file_id`, `filename`, `record_kind`
   (`'lab_panel' | 'ultrasound' | 'prescription' | 'visit_brief' | 'other'`), `recorded_date`,
   `extracted_text`, `biomarkers_json`, `summary`, `pinecone_synced`, `created_at`.
7. `reminders`: `id`, `profile_id`, `kind` (`'period_upcoming' | 'hydration' | 'relief_checkin' |
'prenatal_vitamin' | 'appointment_prep' | 'gentle_checkin'`), `title`, `message`, `due_at`,
   `status` (`'scheduled' | 'delivered' | 'acknowledged' | 'snoozed'`), `created_at`, `delivered_at`.
8. `connector_traces`: `id`, `provider` (`'box' | 'deepgram' | 'pinecone' | 'llm' | 'workos'`),
   `method`, `gateway_path`, `status_code`, `latency_ms`, `outcome`
   (`'ok' | 'blocked_by_gateway' | 'error' | 'preview_mock'`), `note`, `created_at`.

**Required extensions.** Keep identity routing metadata outside clinical tables. Add owner-scoped versions, capture time, source time zone and revision history for editable entries. Store pregnancy episodes with their own IDs and transitions. Preserve unknown dates. Link documents to reviewed values and source versions. Persist consent events, device revocations, mutation receipts, pending provider work, reminder revisions and removal jobs. Keep only minimal metadata for removed entries. Purge superseded sensitive payloads on erasure. Prove that a failed migration leaves the prior database usable.

### 4.2 Cycle and history

Compute `cycleLength` from intervals between up to six recent valid period starts, with a 21–45 day estimate range and the profile average as a fallback. Keep original observations unchanged even when an estimate reaches a limit. Preserve the four phases (menstrual, follicular, ovulatory and luteal) and explain the inputs behind each estimate. Surface `cycleDay`, phase, `nextPeriodDate`, `daysUntilNextPeriod` and `fertileWindow` as estimates with uncertainty when dates vary. Never present estimates as contraception or confirmed ovulation. A missing start date hides the prediction and leaves check-ins available.

Provide a calendar and chronological history with filtering by period, check-in, movement, care session, conversation and report. Distinguish measured, reported and estimated values. Show mood, energy, pain, sleep, hydration, cravings and symptoms with the local date. A user can backdate, correct or remove an entry and inspect what will change. Recompute affected totals, dates, summaries, memory references, active suggestions and future reminders. Mark existing briefs out of date and offer a new version. Never silently modify an exported file.

### 4.3 Pregnancy, pause and recovery

Keep cycle history and each pregnancy distinct. A supplied due date takes precedence over a last menstrual period (LMP) estimate of 280 days. Use gestational days, completed weeks and remaining days, trimester and curated weekly milestones. Clearly label estimates and permit updates from a clinician. Until a date is supplied, keep dates and milestones unknown and use conservative care eligibility.

| User action or state                                       | Required behavior                                                                                                                                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Start a pregnancy                                          | Create a new episode, suspend period predictions and offer optional movement logging and prenatal reminders. Apply pregnancy and trimester exclusions before ranking or starting any activity.                      |
| Correct dates                                              | Recalculate the same episode and replace affected schedules. Distinguish reported movements from a check-in about reduced movement.                                                                                 |
| Pause updates                                              | Immediately stop milestones, reminders, celebratory copy and proactive messages. Allow pause without disclosing a reason. Keep history, access to help and conservative activity restrictions.                      |
| Record birth, loss or another end, or simply stop tracking | Let the user choose whether to give an outcome and date. Offer quiet recovery or postpartum support only by choice. Never assume a live birth, resume fertility predictions automatically or demand an explanation. |
| Beyond the last supported week                             | After week 42, suspend the week display and dated prompts. Offer a neutral check of dates or preferences. Never display week 42 indefinitely or infer an outcome.                                                   |
| Return to cycle tracking or start another pregnancy        | Ask before reactivating reminders. Use relevant cycle evidence and separate episode IDs. Never reassign queued events or prior movement counts to a new episode.                                                    |

**Tracking contract.** Start with `POST /api/pregnancies` and the event envelope in §5.3. Optional fields are `dueDate`, `lmpDate`, `reminders` and `prenatal`. Each change uses `PATCH /api/pregnancies/:id` with the quoted current revision in `If-Match`. Use one `action` per request.

| Action                             | Input and effect                                                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dates`                            | Replace both optional dates. Omitted dates are cleared.                                                                                                                                            |
| `pause` · `resume` · `preferences` | Pause takes no reason. Resume and preferences take optional `reminders` and `prenatal` switches, both off by default.                                                                              |
| `end`                              | Optionally include `outcome` (birth, loss or other), `endDate`, `support` (quiet, recovery or postpartum) and `reminders`. A closure timestamp records the action only.                            |
| `support` · `cycle`                | Choose support after an end or explicitly return to predictions. Each accepts a separate reminder choice. Only periods on or after the recorded end or explicit return count toward new estimates. |

The optional `contentLocale` on start, preferences and resume must appear in `weeklyLocales`. The service checks the reviewed material, rule version, effective date, expiry and regional decision before providing weekly text. With no matching approval the estimate can still show the entered dates, completed weeks and trimester. `pregnancy.milestone` is null and weekly notifications are withheld. See the [clinical register](clinical-safety.md#weekly-material).

An installed device keeps a conflicting movement on the phone. After comparison, an explicit decision to save in the original history resubmits exactly `fetal_kicks: 1` and `resolution: "original"` with the same capture envelope. The server requires an ended episode for that owner, capture within its tracking window and no conflicting receipt. It returns the stored `episodeId` with the log. This operation never moves the event to the current timeline or queues a new memory.

The response includes `trackingStatus`, `trackingPrompt`, `episode`, `episodeId` for new events, `currentOrRecentPregnancy`, `care` and `scheduleRevision`. After day 300, `trackingStatus` becomes `beyond-range` and the weekly estimate is absent. Keep relevant safety checks through the first anniversary of an end. If no date is given, use the stop action as a conservative starting point for safety checks alone. A new check-in or care event with a different episode returns `409`. A confirmed replay stays with its original episode.

On a pause, change or end, cancel local notifications immediately on the acting phone. Propagate cancellation to connected devices and reconcile disconnected devices on next contact. Keep lock-screen content generic because disconnected devices may still have an older schedule. In recovery, offer optional check-ins, questions for a clinician and easy access to urgent help. Never recycle a pregnancy-only suggestion after the episode changes.

### 4.4 Clinical safety

HerSpace supports tracking, comfort and visit preparation. It cannot diagnose, prescribe doses, provide emergency monitoring or guarantee detection. Keep an accessible **Get urgent help** action available without a successful save. Clinical content, translations, severity thresholds and escalation wording require documented review by a qualified clinician before personal use.

- **First response.** Run the same versioned, deterministic rules on available text and structured selections in the client and server. A selected red flag must show the warning immediately, before network, storage or provider calls. Assess typed input on submission and voice as soon as a transcript exists. Recheck the final reply. Preserve the higher severity when results disagree. If transcription fails, explain that the recording could not be assessed and offer the structured check-in and urgent help. Never play a reassuring stock response.
- **Urgent.** Show a high-contrast, screen-reader-announced action to contact the maternity team, OB-GYN or local emergency services immediately as appropriate. Suppress routine care, timers, nudges, speech synthesis, model calls and external recall. Keep the warning across tabs within the app, retry and reload until acknowledged. Acknowledgement records that the person read it. It does not establish symptom resolution. A new report is evaluated independently.
- **Independent triggers.** Preserve severe or sudden abdominal or pelvic pain, severe one-sided pain, heavy bleeding, rapidly soaking pads, fever with severe cramps, fainting, chest pain, breathing difficulty and self-harm crisis language. Never require a person to wait for a duration or combination of symptoms before presenting urgent help.
- **Pregnancy and after birth.** Pregnancy bleeding or fluid leakage and reduced or changed fetal movement each trigger immediate guidance. Do not require pain alongside bleeding or a movement-count threshold. Assess severe or persistent headache, visual changes, extreme hand or face swelling, fever of 38°C or higher, inability to keep fluids down and other reviewed warning signs independently. Retain the relevant warning checks through the year after a reported delivery even if the display mode changes. A user can report a current or recent pregnancy without storing an outcome.
- **Caution.** A pain score of 8/10 or higher, persistent severe pain, recurring dizziness and flagged lab results prompt appropriate clinician follow-up and an optional visit question when no urgent rule applies. Use the report's own flags or ranges. Missing data must never imply safety. If the rules cannot run, show clinician-reviewed help text and explain that the report has not been assessed. A normal result must never be described as an all-clear.

Use [CDC maternal warning signs](https://www.cdc.gov/hearher/maternal-warning-signs/index.html), [NHS guidance on changes in movement](https://www.nhs.uk/pregnancy/keeping-well/your-babys-movements/) and [NHS guidance on pregnancy bleeding](https://www.nhs.uk/pregnancy/common-symptoms/vaginal-bleeding/) as review inputs. Record source, version, applicable region, reviewer, decision and regression cases for each change.

### 4.5 Scheduling and delivery

Create one logical reminder per owner, purpose and source occurrence. Examples include an estimated period within two days, a follow-up two hours after an eligible non-urgent pain report of at least 6/10, weekly pregnancy milestones, hydration and opted-in prenatal routines. Use the original event time and the user's IANA time zone. Respect quiet hours, travel, daylight-saving changes, acknowledgement and snooze. Skip stale follow-ups after a late sync. Recalculate future occurrences when their inputs change.

Return active reminders separately from an authoritative seven-day schedule including future items, snoozes and cancellations (§5.3). Emit changes after commit through SSE while connected. Refetch the schedule on launch, resume, reconnect, account or permission change. Reconcile by stable ID and revision, cancel obsolete local requests and avoid double delivery from the stream and device. A server dispatch timestamp cannot prove OS display.

Schedules cover the next 168 hours. Hydration and evening check-ins use 10:00 and 18:00 local time. Prenatal routines use 09:00. A milestone or period preparation becomes available at 07:00. Defer pain follow-ups during quiet hours to the next available minute. A repeating routine that would move to another day is skipped. For a nonexistent local time use the first valid minute after the gap. For a repeated time use the first occurrence. Travel recalculates wall-clock schedules while preserving elapsed-time follow-ups and recorded history.

Subscribe to `GET /api/events?schedule=1` for a `schedule_changed` event with the committed revision. Fetch `GET /api/state` after a change or missed connection. Replace the entire schedule, including removal of absent items, even if an ID has fallen out of the most recent 256 cancellations. Use the same ID for a snooze with a new revision. Paired devices can post `{revision, permission}` to `/api/reminders/applied` with `granted`, `denied` or `unavailable`. A stale revision returns `409`. This reports schedule handling only. Device display remains unknown.

The initial phone release schedules up to 60 known reminders on the device. Local requests carry generic copy, a numeric ID and an opaque revision marker. Android uses inexact scheduling and can delay an alert. A new server event created while the app is closed appears when the app next connects. Promising immediate delivery of those events requires a separately verified [remote push channel](https://capacitorjs.com/docs/apis/push-notifications). No reminder is an emergency service. Keep a visible in-app alternative when notifications are denied or delayed.

## 5. HTTP API Contract

The following is the target contract. The existing web client uses the routes in §5.1. Harden their access and extend them without silently changing the meaning of existing fields. New lifecycle operations in §5.2 require migration and matching client tests. The public website, sample, session service, operational endpoints and owner API have different access rules even where they share route names.

### 5.1 Companion routes and preview behavior

Use JSON unless multipart is specified. Check ownership on every resource including nested IDs and SSE subscriptions. Personal responses carry `Cache-Control: no-store`. Keep runtime metadata and raw connector details out of public responses.

| Method and path                     | Request and result                                                                                                                                                                                                                                                                                                            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`                   | Public minimal liveness and capability mode only. Move Sprite hostname, DB path and operational details to authorized inspection.                                                                                                                                                                                             |
| `GET /api/state`                    | Profile, local date, estimates, episode, latest log, movement total, care, recent sessions, record summaries, conversations, active reminders and the schedule in §5.3. Include consent, availability and sync state.                                                                                                         |
| `PATCH /api/profile`                | Update supplied profile fields only, including display name, time zone, quiet hours, tracking preferences and corrected dates. Return fresh state. A mode change follows §4.3 and cannot silently end an episode.                                                                                                             |
| `POST /api/periods`                 | `start_date`, optional `end_date`, `flow_intensity` and `notes`. Return `period` and recalculated `cycle`.                                                                                                                                                                                                                    |
| `POST /api/logs`                    | Submit dated measurements, `symptoms` as an array, `free_text` and optional `fetal_kicks` increment. Return `log`, `safety`, `safetyLevel`, `memorySynced` and sync receipt. Movement-only entries preserve the day's other symptoms.                                                                                         |
| `POST /api/companion/chat`          | `{ text }` of 1–4,000 characters. Return the structured turn below.                                                                                                                                                                                                                                                           |
| `POST /api/companion/voice`         | Multipart `audio` under 10 MiB. Accept `previewTranscript` only for a designated synthetic sample in preview. Return a structured turn or an explicit transcription failure.                                                                                                                                                  |
| `GET /api/relief/catalog`           | Eligible `activities` ranked by symptoms and past outcome, after safety and episode filtering.                                                                                                                                                                                                                                |
| `POST /api/relief/sessions`         | Start with `{ action: "start", activity_id, pain_before }` or complete with `{ action: "complete", id, pain_after, helped, notes? }`. Return session and applicable memory status.                                                                                                                                            |
| `GET /api/vault/records`            | List summaries. With `?id=` return the owner's extracted text and review state.                                                                                                                                                                                                                                               |
| `POST /api/vault/sync`              | Sync approved Box folders, deduplicate file versions and return count and summaries. Index reviewed values only with consent.                                                                                                                                                                                                 |
| `POST /api/vault/upload`            | Multipart `file` containing a searchable PDF or UTF-8 text or Markdown. Validate size including Box overhead. Return the record for review. Explain unsupported scans.                                                                                                                                                        |
| `POST /api/vault/visit-brief`       | Prepare one page of PDF and Markdown from reviewed entries. Return `record`, `markdown`, `pdfBase64` and destination status. Set `saveToBox: true` to explicitly request a Box copy. The personal default is local. Return `destination` as `local`, `box`, `partial` or `failed`. Keep paired formats as one logical record. |
| `GET /api/events`                   | Authenticated SSE for reminder, schedule, log, safety, conversation and vault updates. Reconnect with backoff, refresh authoritative state after gaps and close on revocation.                                                                                                                                                |
| `POST /api/reminders/:id/ack`       | Empty body acknowledges. `{ snoozeMinutes }` reschedules. Return the revised occurrence and refresh the schedule.                                                                                                                                                                                                             |
| `POST /api/cron/tick`               | Authorized scheduler only. Repeat calls cannot create duplicates. `{ simulate: true }` is restricted to the synthetic demonstration environment.                                                                                                                                                                              |
| `POST /api/demo/load-persona`       | Sample only, accepts `{ persona: "amara" }` or `{ persona: "nadia" }`. Reset per visitor. Unavailable on a personal Sprite.                                                                                                                                                                                                   |
| `GET /api/sprite/inspect`           | Authorized diagnostics include runtime identity, SQLite path, bytes and counts, mode, environment name audit and up to 40 redacted traces.                                                                                                                                                                                    |
| `POST /api/sprite/verify-box-guard` | Authorized fixed sentinel probe in a dedicated test environment. No user-supplied file ID. Identify live refusal, unconfirmed result or simulation separately.                                                                                                                                                                |

The shared [safety rules](clinical-safety.md) return `rulesVersion` in the safety object. A check-in may include a transient `currentOrRecentPregnancy` boolean to apply maternal warnings without recording an outcome. Logs and typed turns may supply a `minimumLevel` of `normal`, `caution` or `urgent`. It can only raise the server assessment.

A turn includes `id`, `transcript`, `replyText`, `safetyLevel`, `safety`, `audioType`, `audioBase64`, `suggestedActivities`, `memoryCitations`, `recordCitations` and `memorySynced`. Audio may be null. Return citations only for evidence actually used and still authorized. An urgent turn has no audio, activities or external citations. Show spoken replies as text even if playback fails.

Local preview defaults to fictional profiles, a sample transcript, silent audio and fixture providers. Display **Local Preview Connectors**. All simulated traces, including a simulated Box refusal, stay `preview_mock`. Keep the live service setting independent of whether an environment is a synthetic demonstration. Never present sample output as a personal result.

### 5.2 Account, history and data controls

| Route                                                                          | Required behavior                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/account/start` · `GET /api/account/status`                          | After verified sign-in, start or resume provisioning for the authenticated subject. Return `pending`, `ready`, `retryable` or `unavailable` and a non-clinical support reference. Only a ready account may bind a device. |
| `POST /api/devices/pair` · `GET /api/devices` · `DELETE /api/devices/:id`      | Confirm a short-lived, single-use pairing for this owner. Show recognizable device names and last activity. Revoke sessions, pending access and event streams on removal.                                                 |
| `POST /api/session/logout`                                                     | Revoke the session, close streams, cancel local schedules and clear protected working data using the unsynced-draft rules in §7.                                                                                          |
| `PUT /api/profile/setup`                                                       | Save a paired owner’s [first-use preferences](access.md#opening-the-companion) once with §5.3 capture metadata. A null `setup` on the owner dashboard indicates first use.                                                |
| `GET /api/consents` · `PUT /api/consents/:purpose`                             | Respond with `consents`. Write `{version, granted}` and persist the effective time, recipient binding and decision. Changes affect pending work immediately.                                                              |
| `POST /api/pregnancies` · `PATCH /api/pregnancies/:id`                         | Start an episode or explicitly update dates, pause, resume or end it. Outcome and end date are optional. Return updated episode, care eligibility and schedule revision.                                                  |
| `GET /api/history`                                                             | Cursor-paged `items` and `nextCursor` filtered by local date range, kind and episode. Include stable source IDs, revision, origin, occurrence time and review status.                                                     |
| `PATCH /api/history/:kind/:id` · `DELETE /api/history/:kind/:id`               | Correct or remove an owner entry with the expected revision. Allow only editable fields. Preserve original report provenance. Return affected summaries and cleanup status.                                               |
| `POST /api/vault/records/:id/review`                                           | Confirm, amend or exclude each extracted result with unit, source version and provenance. Never rewrite an original report.                                                                                               |
| `GET /api/exports`                                                             | Show an owner the dates, formats and status of transfers across paired devices. A completed transfer cannot confirm the copy is still on disk.                                                                            |
| `POST /api/exports` · `GET /api/exports/:id` · `GET /api/exports/:id/download` | After reverification, prepare and retrieve a private export including human-readable and structured data. Recheck scope, availability and expiry at download.                                                             |
| `POST /api/removals` · `POST /api/removals/:id/retry`                          | Separately authorize memory cleanup without removing primary records. Retry blocked destinations with fresh verification and confirmation.                                                                                |
| `POST /api/account/closure` · `GET /api/removals/:id`                          | Confirm scope and start closure. A status-only receipt with separate identity verification can report remaining actions after ordinary access ends.                                                                       |

**Data rights.** Follow the [export and removal protocol](access.md#export-and-removal) for the verification, operation ID, one-time transfer, receipt and retry rules. Keep confirmed withdrawals, suppression markers and receipt dates separate from the health database. Restore those protections before allowing reads or jobs. A simulated cleanup cannot prove provider or backup erasure.

**History and corrections.** Use inclusive `from` and `to` local dates, `kind` (period, log, movement, conversation, care or report), `episodeId` (UUID or `cycle`), `limit` (1–50) and `cursor`. Reuse the same filters with `nextCursor` until it is null. `days` gives calendar counts and `episodes` gives the owner's tracking periods. The cursor is bound to the environment and filters. Each item includes the capture zone, original occurrence time, local date, evidence type, units, origin, current revision and an authorized report link when applicable.

Use the optional `on` date with `GET /api/history` to narrow entries for one calendar day without losing the other matching days and counts. Add `?version=N` to a single period, check-in, movement or care read for a retained version. Only the current live source can be changed. Removing it also removes its earlier versions. A cycle estimate includes `evidence` with the sorted starts, actual intervals, rounded length and whether values vary or the estimate was limited. A period uses the original capture zone for validation, independently of later travel.

Fetch a single current entry with `GET /api/history/:kind/:id` when comparing conflicting edits. Only the paired owner can see that source. Send the quoted revision in `If-Match`. A period accepts its start, end, flow and notes. A check-in accepts its fields and local date. A movement accepts its count and local date. Care accepts pain, helpfulness and notes. Use the original field names from the write contract. Delete with `{"confirm":true}`. Read the updated `state`, `item`, `safety` and `cleanup` from the response. Refresh before trying again on a `412`. Corrections cannot move an entry to a different pregnancy. A removed Box identifier is suppressed on future syncs. The user controls the original file.

**Device reports.** Submit a single multipart `file` to `POST /api/vault/local` to keep it in the personal runtime without a partner request. The separate `POST /api/vault/upload` requires Box permission and the quoted selected folder revision in `If-Match`. Check the whole multipart body at the public boundary and again on Box encoding. Confirm ownership, version and exact bytes before reporting an upload. On an uncertain reply, repeat with the same file. An existing name with different contents blocks the write.

Schema 19 adds `report_documents` for original bytes, SHA-256, MIME type, parser, printed date and page start offsets by source version. The detail response includes `original` when retained. Use `GET /api/vault/original?id=…&version=N` for a protected attachment. Removal cascades to originals. The PDF reader accepts up to 250 pages and 2 MiB of readable text. Only plain UTF-8 text or Markdown up to 2 MiB is accepted for non-PDF reports. The date of addition or file modification is labeled separately if a unique printed date is unavailable.

For a selected Box report over 4 MiB, request 4 MiB ranges with its exact version. Check each returned range, total and length. Accept a full response only from byte zero within the 64 MiB file limit. `box_sections` holds verified sections from one interrupted selection for retry within an hour. A scheduled tick removes expired fragments. Changing or withdrawing the folder grant clears them. Check the listed version again after transfer and before saving.

**Box file selection.** With file permission, `GET /api/vault/box` reports the assigned account and selected IDs. Submit an empty object to `POST /api/vault/sync` to check available folder IDs, the current selection, report metadata, unavailable counts and affected reviews. No automatic content download. Use its `revision` in `POST /api/vault/folders`. The `create` action takes `folders` containing `records` or `briefs`. The separate `use` action requires the exact `root` ID and both `records` and `briefs`, with null for unchecked folders. At least one must be selected.

Send only the chosen file's opaque `selection` to `POST /api/vault/import`. A current version returns `record` and `replayed`. A matching original reuses the record. A new version invalidates earlier reviews even if the text is unchanged. `boxSource` on the record reports its provenance and whether it has been superseded. Never adopt an arbitrary file ID, content URL or folder path from a client.

**Result review.** Read `GET /api/vault/records?id=…` for the original text, extracted values, aligned `sourceLines`, current decisions, revision and `sourceVersion`. If the source line is unavailable, compare against the complete original. Unreadable scans require a searchable copy. Submit the source version and one decision per zero-based index to the review route with `If-Match`. A decision includes `index` and an `action` of `confirm`, `exclude` or `amend`. An amendment includes `result` with name, value, unit and report flag. Each changed extraction needs fresh review. Optional `shareWithMemory` and `shareWithModel` require their respective document and provider grants. Only reviewed values are eligible for briefs and outbound requests. The editable development accounts have pre-reviewed fictional examples.

**Review provenance.** The report lookup includes aligned `evidence` with page, line, printed token and unit, context and flag basis (`printed`, `range`, `none` or `uncertain`). An unmatched, clipped or uncertain result needs an explicit correction or exclusion. The signed-in UI separates local review from confirmation for the named processors. For optional use send only the corresponding `permissions.memory` or `permissions.model` value returned by the detail lookup alongside the respective boolean. Each value binds this document, extraction and revision to both current permission records. A stale or missing approval requires a fresh review. The response includes the updated permissions and active per-report `sharing` choices. Memory gets the included names, values, units and date. Model assistance uses the included names, values, units and flags. Neither receives source lines, excluded fields or the original file.

**Appointment records.** Schema 20 adds `appointments`, `brief_previews` and `brief_selections`. Send a captured event to `POST /api/appointments` with `title`, `date`, nullable `time`, IANA `zone`, `questions`, `checklist` items with text and done, a nullable `reminder` containing date and time in that zone, `range`, `selected` and `includeAppointment`. A missing visit time keeps the day open through 23:59. Use `GET /api/appointments` for `upcoming` and `history`. Use a new event and the quoted revision for a partial `PATCH /api/appointments/:id` or `{"cancel":true}`. History accepts the `appointment` kind, including retained versions. Changes reconcile the private schedule without writing to an external calendar.

**Choosing the brief.** Read `GET /api/vault/brief-sources?from=YYYY-MM-DD&to=YYYY-MM-DD`. Pass the same `stamp` and next `offset` to continue. Each item has a dated line and an owner-scoped `ref` with kind, ID and revision. Reviewed report references also contain the version and zero-based field. Only eligible results appear. Send `action` set to `preview` and a `selection` to `POST /api/vault/visit-brief`. The selection carries nullable `appointmentId` and `appointmentRevision`, `includeAppointment`, `range` with inclusive from and to dates, `questions`, the chosen references in `selected` and `omissions` with the catalog stamp and omitted count. Review the rendered `page`, `pdfBase64` and `markdown`. Overflow returns 422 with the affected item. Keeping the files requires `action` set to `keep`, the unchanged selection and the returned `previewId` within 30 minutes. Check the exact document bytes and current revisions again before committing. A mismatch returns 409. A matching repeat returns the same record. The checklist stays separate from both files.

**Approving a Box copy.** Review both retained files, the original Box account and the private VisitBriefs folder. Use the quoted `delivery.offer.approval` from the private record as `If-Match` on the confirmation below. This binds the selection, account grant, folder revision, names, sizes and SHA-256 digests. A new selection requires fresh confirmation. An absent or mismatched approval returns 412. `delivery.proofs` gives the file IDs, versions, byte counts, attempts and last verification dates. `sending`, `partial` and `failed` are unconfirmed. A `box` result requires reopening both versions through the connector, comparing each byte to the frozen copy and checking their private location again. A corrected or superseded report blocks delivery. Removing a local reference suppresses its reimport, including an unacknowledged transfer by account and name or transfer fingerprint. Originals remain in Box.

**Visit brief.** Submit an empty object to the personal visit-brief route to create a local preview. Confirm with `{"saveToBox":true,"previewId":"<record UUID>"}` to upload that exact PDF and Markdown. Corrections mark previous previews `outdated` and block a new upload from a stale snapshot. A confirmed upload returns its existing record on replay. Add `includePdf=1` to a visit brief record lookup to retrieve retained `pdfBase64`, `destination` and `outdated`. A partial or uncertain delivery requires the same preview ID and explicit confirmation. Check Box file names and exact bytes, reuse matching files and upload only missing parts. An ambiguous name or changed file stops the retry. Never silently replace an external file.

The [access contract](access.md) also defines `GET /api/session`, `POST /api/session/refresh`, the separate sample routes, the verification header, scope checks and the synthetic identity adapter. Owner sessions and provider grants have independent lifetimes.

### 5.3 Repeat-safe writes and schedule reconciliation

**Personal patterns.** `GET /api/patterns` reads the current timeline on the personal service. Optional inclusive `from`, `to` and `periodId` select recorded local dates. A period without an end contributes its reported start only. The response separates `items` and `dismissed`. Each item includes its scope-bound ID, revision, eligible observation dates, numerator, denominator, exceptions, missing and excluded counts and links by History kind, ID and revision. Open the current source and compare the version before displaying it. Redo the review on a mismatch.

A Care summary counts explicit yes answers among completed, rated sessions for one activity. No and unsure remain visible. A symptom summary counts selections among check-ins with recognized symptom selections, without treating an unselected symptom as absence. One report of a symptom, or one rating, cannot establish repetition. No automatic inference from notes or pain changes. Keep earlier settings out of the denominator and suppress routine review while guidance is open or tracking is paused, quiet or beyond range.

`PATCH /api/patterns/:id` takes the same filters, quoted summary revision in `If-Match`, a fresh event envelope and `action` of `pin`, `dismiss` or `restore`. The choice follows the topic across date filters on this timeline. Pinning requires comparable repeated evidence. Corrections and removals retire dependent pins. Invalidate related notices on a changed source, tracking context, memory withdrawal or dismissal. A local pin grants no permission for notifications or processor use.

**Care timers.** `POST /api/relief/sessions` accepts the same event envelope. Use `start` with an eligible `activity_id` and optional `pain_before`. The accepted start on the personal service sets the clock. If a session is open, `existing: true` returns it for review. `GET /api/state` includes `activeCare` with the session, eligibility and the measured timer. Only the authenticated controlling device sees `here: true`. Reconcile elapsed milliseconds on reopening and use the local monotonic clock between observations.

Send the session `id` and timer `revision` with `pause`, `resume`, `handoff`, `extend`, `stop`, `cancel` or `complete`. An explicit handoff pauses a running session. An extension adds a minute up to five times on activities which allow it. Stop freezes elapsed time for feedback. Cancel keeps the source without completing it. Completion accepts optional `pain_after`, `helped` (−1, 0, 1 or null) and `notes`. A skipped rating stays null. The response contains the session, timer, receipt, acceptance, assessment and memory state. An old client may complete its original unmodified timer. Reject obsolete controls and check episode, eligibility, outstanding guidance and device authority before continuing. The timer revision is independent of the History correction revision.

For `POST /api/logs` and check-in corrections, `declined` lists unique unanswered field names drawn from `mood`, `energy_level`, `pain_level`, `sleep_hours`, `hydration_glasses`, `symptoms`, `cravings` and `free_text`. The stored log returns this list as `declined_json`. A blank field carries no measurement. An explicit zero remains a measurement where allowed. Reject empty submissions and conflicting choices. Accept up to 500 characters of craving text and evaluate it with the notes for urgent signals. Return the optional processing state in `memoryStatus`. Verify the event, source, time, date and safety level before confirming a receipt.

A check-in includes an opaque `clientEventId` generated once, `occurredAt` with offset, `timeZone` and `episodeId` when relevant. Send the same ID as `Idempotency-Key` on every retry. During migration, accept a legacy online submission without this envelope only from an explicitly supported older client. Never queue or automatically retry an unkeyed write. After migration require keys for all replayable mutations.

```http
POST /api/logs
Content-Type: application/json
Idempotency-Key: event-example-001

{"clientEventId":"event-example-001","occurredAt":"2026-12-28T10:15:00+01:00","timeZone":"Africa/Lagos","episodeId":"episode-example","fetal_kicks":1}
```

The envelope covers logs (including movement), period entries, the start and completion of care sessions, and reminder acknowledgements or snoozes. Use 8–128 ASCII letters, digits, underscores or hyphens for the ID. The optional `origin` is `web`, `ios` or `android`. The compatibility path accepts only `X-HerSpace-Client: web-0.1` without any key or envelope fields. Interactive chat, audio and Box actions require deliberate submission. Never send them through the offline queue.

The `receipt` returns `clientEventId`, `entryId`, `receivedAt`, `revision` and `replayed`. Optional indexing reports `memoryStatus` as off, pending, sending, retry, uncertain, complete, failed or cancelled. Only complete sets `memorySynced`. Retry eligible transfers at most twice, after 30 and 120 seconds. Check the saved revision through [document fetch](https://docs.pinecone.io/reference/api/2026-10/data-plane/fetch_documents) or [vector fetch](https://docs.pinecone.io/reference/api/2025-10/data-plane/fetch) after an ambiguous result or expired lease. Recheck the source and its original grant before sending.

- Atomically persist the owner-scoped operation, entry, receipt and pending effects. The same ID and same normalized input return the original entry ID and current processing status. A different body with the same ID yields `409`. A second intentional tap has a new ID. Preserve deduplication through restart and removal without retaining deleted clinical text.
- Use the captured local day for history and follow-ups. Store receipt time separately. Conflicting edits require the current revision via `If-Match`. Offer a review of the saved and pending versions on conflict. A closed episode, revoked consent or changed owner must never silently redirect an entry.
- Record optional provider work inside the transaction and deliver it after commit. Deduplicate by source ID, revision and destination. Reconcile an unknown remote result before retry. Update `memorySynced` and destination states truthfully. A failed index write does not erase a saved check-in.
- `reminders` retains delivered, actionable items. `reminderSchedule` contains `revision`, `generatedAt`, `through`, `timeZone`, `items` and `cancelledIds`. Each item carries `id`, `revision`, `dueAt`, `kind`, `status` and a generic display string. Include scheduled and snoozed items before dispatch. Apply a snapshot only if its revision is newer than the last applied revision for this owner. Remove obsolete local IDs. A received event alone cannot confirm notification delivery.

Errors include a stable code, a plain-language explanation, retry guidance and an opaque reference. Use `401` for reauthentication, `403` for unavailable permissions, `404` for absent resources, `409` for conflicting input, `412` for stale revisions, `413` for size and `422` for invalid content. Retry a lost response, timeout, `429` or temporary service failure with the original key and bounded backoff. Surface stalled work and a manual retry. Never replace a safety warning with a transport error.

## 6. Website and companion

### 6.1 Public website

Use React, Vite, Tailwind and Framer Motion in `www/` with locally served fonts, a warm linen light theme and an evening theme.

- **`/`** opens with “Her whole rhythm. Her own private computer.” Pair the headline with an interactive, explicitly fictional phone preview of Cycle, Friend, Care and Pregnancy. Provide **Open web app** and **Get mobile app**. Describe user benefits and verifiable limits without claims about competitors.
- **`/how-it-works`** traces one check-in from phone to private Sprite to each optional provider. Supply a text equivalent of the architecture diagram, a clear explanation of sleep and sync, and clinical boundaries.
- **`/privacy`** explains data recipients, consent, identity, availability, retention and deletion, device protection, Box scope, export and how to get help. Say which controls are available today. Do not imply that removing API keys from the Sprite keeps data from reaching providers.
- **`/download`** identifies the current version, platforms, supported OS versions, update process and verified channels. Serve a signed APK at `GET /download/herspace.apk` with the correct media type, attachment filename, size and matching SHA-256. If absent, return `404` and hide the install action. Show a verified TestFlight invitation during beta and store links when actually available. Keep Xcode installation in developer documentation. Label a browser home-screen shortcut separately.

The [data flow diagram](images/herspace-architecture.svg) illustrates the proposed personal service. Public routes never read session, health or event endpoints. Use `GET /download/manifest.json` for a filtered list of verified channels. Missing Android and TestFlight channels are null. The service checks the manifest for the app ID, version, source revision, signature and installation attestations and compares the APK bytes against the recorded size and SHA-256. Only a current, explicitly tested invitation can point to TestFlight. Keep the release directory under trusted operator control.

### 6.2 Companion navigation

| Tab        | Everyday use                                                                                                                                                                                                                                   |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Today**  | An urgent action when applicable, otherwise the cycle or pregnancy ring, check-in, reminder actions and a relevant activity. Open **History** here. An empty profile can track without dates.                                                  |
| **Friend** | Text and tap-to-record or hold-to-talk voice messages. Provide recording status, cancel, review, mute, replay, dated citations, accessible text and failure recovery.                                                                          |
| **Care**   | Filter eligibility before ranking. Offer guided breathing, rest, warmth, hydration and movement where appropriate. Resume an interrupted timer and record before/after pain and whether it helped. Distinguish a past report from a guarantee. |
| **Vault**  | Review reports and source text, manage tracking and pregnancy transitions, and prepare a one-page OB-GYN visit brief. Preview, correct or exclude results and select a destination before sharing.                                             |

Provide **Account & privacy** from the profile menu for devices, lock, reminders, consent, export, removal, sign-out and help. Place advanced connection settings and authorized **Inspect Sprite** details here. Sample controls never appear in a personal session. Show a clear status for offline, pending, saved, partially synced and failed operations.

## 7. Native mobile apps

### 7.1 Platform behavior

Use `capacitor.config.ts`, `ios/`, `android/` and `www/src/native/`. Configure `appId` as `xyz.herspace.app`, `appName` as `HerSpace` and `webDir` as `www/dist`. Both native projects package the same verified bundle. `Capacitor.isNativePlatform()` selects the companion before rendering marketing elements. Match the cold-start window, splash, safe areas and status bar to `#f7f3ee` or `#161311`. Supply branded iOS and Android adaptive icon assets.

- Set `HERSPACE_MOBILE_ORIGIN` at build time. If offering advanced pairing, accept only additional HTTPS origins reviewed in `HERSPACE_MOBILE_ENDPOINTS`. [Device access](access.md#installed-device-sessions) specifies isolated preflight, verified logout before changing service and same-owner recovery for `X-HerSpace-Session: expired`.
- Use iOS `LocalAuthentication` and Android `BiometricPrompt` with device passcode fallback. Offer immediate, one-minute, five-minute and off settings. Mask private app-switcher snapshots even when optional biometric unlock is off. On cancellation keep private screens covered. Never reveal history through a notification or deep link before unlock.
- Use `@capacitor/local-notifications` for known occurrences (§4.5). Ask on opt-in, show generic copy by default, handle permission changes, cancellation, restart and OS scheduling limits. See [local notification behavior](https://capacitorjs.com/docs/apis/local-notifications).
- Use `@capacitor/haptics` for optional start, stop, save, warning and breathing cues. Always provide visible and accessible equivalents. Respect system motion and haptic settings.
- Declare `NSMicrophoneUsageDescription`, `NSFaceIDUsageDescription`, `RECORD_AUDIO`, `POST_NOTIFICATIONS` and `USE_BIOMETRIC` where applicable. Handle unsupported formats, denied permission, incoming calls, audio interruption and route changes. A recording may never start in the background or resume without a user action.

### 7.2 Offline work

Support offline check-ins and movement entries after a successful private pairing. Bundle the safety rules with the app. On web, run the rules while the app is loaded and keep an unsent form in memory with explicit retry. Do not promise an offline web cold start. Never silently discard an entry or report a successful save after storage failure.

1. Run safety checks immediately. Persist the minimal native draft before confirming **Saved on this phone**. Use encrypted device storage scoped to verified account, endpoint and episode, with keys protected by Keychain or Android Keystore. Exclude it from ordinary backups. [Capacitor Preferences](https://capacitorjs.com/docs/apis/preferences) is for lightweight settings. Never store plaintext clinical drafts or sessions in Preferences or browser local storage.
2. Limit the queue to 100 entries. Keep the form unsaved and explain how to make space if full. Show pending count and event times. Resume the queue after unlock, connectivity and session validation. Send entries in original order with §5.3 keys. Move a conflict to an explicit review state. Purge only confirmed drafts. A delayed sync must not move an entry to another day.
3. Before voluntary sign-out or switching destination, offer sync, cancel or explicit discard. On confirmed exit clear affected keys, drafts, cached data, media and notifications. Remote revocation stops server access immediately. A disconnected device can only clear its local state on next verified contact. Require local unlock and expire offline access after a configured, disclosed interval since the last verified session. With no approved interval, require reconnection. Keep urgent help accessible during reauthentication.
4. On upgrade, migrate the encrypted queue and reconcile the schedule before enabling new writes. Preserve recoverable pending items on an interrupted migration. When credentials or storage are unavailable, keep urgent help reachable.

### 7.3 Signing and distribution

Follow the [Capacitor 9 toolchain requirements](https://capacitorjs.com/docs/updating/9-0), including Xcode 27+, iOS 16+ and Android minimum SDK 26. Keep signing keys, passwords, provisioning profiles and health data out of source and build logs.

- `make mobile-sync` builds and synchronizes both platforms. `make android-apk` produces a signed release APK. Verify identity, version and [signing continuity](https://developer.android.com/studio/publish/app-signing) through an upgrade. Prepare a signed Android App Bundle for the Play channel.
- Separate simulator compilation from `make ios-ipa`. The latter archives and exports a signed, provisioned device IPA. A missing identity must produce an actionable failure. Verify the archive and an actual [TestFlight installation](https://developer.apple.com/testflight/) before calling the iPhone beta available.
- `make mobile-artifacts` copies verified packages and a release manifest with version, build, source revision, byte lengths and checksums to `artifacts/latest/`. Publish only approved artifacts. Document supported client versions, migration and rollback for each release.

## 8. Release evidence

Each row requires a recorded result against the candidate build. Use fictional profiles and isolated provider accounts until all personal-pilot prerequisites are met. An unavailable dependency must remain visible in the evidence.

| Check                     | Required result                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Baseline                  | `make setup`, `make fmt && make ci` and `node --check` on changed scripts. Exercise migrations, health calculations, PDFs, provider errors, owner isolation, session revocation, consent, synchronization and bridge fallbacks offline.                                                                                                     |
| Private start             | A first-time tester can provision, skip dates and optional permissions, save a first check-in, recover it on another phone and revoke the first. Sample data and grants stay separate through failure and retry.                                                                                                                            |
| Offline urgent input      | With no connection select **Reduced fetal movement**. The urgent action appears before save, is announced and remains visible through a failed save. Reconnect and keep one event with its original time. Cover text, symptom chips, unavailable speech and a server disagreement.                                                          |
| Interrupted write         | Drop the first successful response and replay twice across a restart. One movement is counted once. A distinct second event counts again. One eligible pain entry creates one follow-up and one authorized memory revision.                                                                                                                 |
| Pregnancy and history     | Test date correction, pause, loss, birth, an unspecified end, recovery, 59 days past the estimated due date and a second pregnancy. No frozen week 42, unsolicited milestone or misplaced event. Correcting a source updates estimates, future reminders and the next brief.                                                                |
| Closed phone              | A non-urgent 7/10 pain entry yields one future follow-up two hours later in the schedule before dispatch. With permission granted and no quiet hours, close the app and verify one generic notification. Verify none after cancellation or denial. Test snooze, quiet hours, daylight-saving changes, travel and two-device reconciliation. |
| Data rights               | Decline optional sharing and track successfully. Withdraw mid-retry, export, remove a record and close an account. Verify provider state, local cleanup and restored backup behavior. A Box original remains user-managed.                                                                                                                  |
| Browser and accessibility | `node scripts/check-browser.mjs` covers all public routes and app flows at 375×812 and 1440×900 in both themes. Check keyboard, focus, error messages, contrast, large text, reduced motion, layout, console and expected API statuses. Separately test VoiceOver and TalkBack with at least one physical phone per OS.                     |
| Native builds and service | Verify both signed packages, download bytes, first install, upgrade, biometrics, audio, haptics, notification and offline relaunch on physical devices. Verify a real authenticated Sprite sleep/wake, restore and live connector round trips with `make sprite-check`. Distinguish preview traces from gateway proof.                      |

**Pilot performance targets.** On identified reference phones measure at least 20 trials per scenario, reporting the 95th percentile and failures. Aim for a usable bundled screen within two seconds of cold launch, local safety feedback within 250 ms of selection, protected draft confirmation within one second, and a visible progress or retry action within two seconds of a slow network call. Measure wake and voice completion separately under normal and constrained networks. Never delay urgent help for a benchmark.

**Personal pilot entry.** Require device and recovery evidence, a clinical review of the supported regions, privacy review of provider terms and retention, named support contacts, an incident response plan and a successful restore and rollback exercise. Publish service duration, cost and export options. If access ends, offer a documented recovery or export window and apply the reviewed deletion policy.

**General release.** Verify real user installation and update channels, resolved critical pilot issues, monitored failures without clinical payloads, support capacity and a staged rollout with stop criteria. Check [Apple review and privacy rules](https://developer.apple.com/app-store/review/guidelines/#privacy) and the [Google Play health declaration](https://support.google.com/googleplay/android-developer/answer/14738291?hl=en) for the chosen channels. A demonstration, simulator build or successful submission alone cannot establish release readiness.
