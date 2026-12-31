# HerSpace

HerSpace is a phone companion for cycle tracking, pregnancy, and everyday care. Ask what helped the last time you had cramps, try a timed activity, and record how you feel afterward. When a visit is coming up, turn your recent history and lab reports into a one-page brief for your clinician.

**Product requirements.** The [personal service contract](docs/production.md) and [everyday journeys](docs/journeys.md) define the intended release on iPhone, iPadOS, Android and web. The current interface is the design baseline. The personal service and all integrations still need independent live verification.

**Local preview** runs with fictional profiles and simulated connectors. Account setup and recovery can be exercised with isolated fictional identities. Real sign-in, live provisioning and deployment remain unavailable. Use sample information only in the preview.

| Today                                                                       | Voice and memory                                                                              | Pregnancy                                                                          | Box records                                                                              |
| --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| ![Amara’s day-two cycle ring, check-in and reminder](docs/images/today.png) | ![A sample voice conversation with a dated memory and two activities](docs/images/friend.png) | ![Nadia’s week 18 pregnancy ring and prenatal reminder](docs/images/pregnancy.png) | ![A fictional blood panel with extracted values and report flags](docs/images/vault.png) |

## Release and development builds

`make build` emits the personal companion in `www/dist`, the information site in `dist/release/site` and the private service in `dist/release/owner`. Inspect the module lists, file hashes and route references in `dist/release/inventory`. The service checks its configuration and dedicated storage before opening account data. After provisioning, `npm start` starts the [private API](docs/managed.md#personal-runtime) only with an active assignment and distinct request and scheduler verification keys. Personal enrollment remains closed.

`make build-development` writes the loopback-only targets under `dist/development`. Development identities and simulated provider traffic belong to those targets only. Never deploy development outputs or reuse their data files for a personal account.

The [managed identity service](docs/managed.md) runs separately from the private runtime. The single **Sign in** button opens HerSpace’s hosted WorkOS AuthKit page. iPhone and iPad use a system authentication session, and the service verifies the one-time return. It requires a WorkOS application, a private registry and verified return domains for the installed apps. Live enrollment has not been qualified.

[Managed provisioning](docs/managed.md#owner-provisioning) reserves one environment per verified subject and reconciles interrupted allocations. `make owner-image` builds a local Linux image. Only the separate provisioning worker can create a Sprite. The [private support runbook](docs/managed.md#usage-and-incident-response) covers metering, funding holds and recovery. The image and Fly integration require release qualification before enrollment.

A configured [private router](docs/managed.md#private-routing) checks account and device authorization before accessing the assigned service. Personal records and export creation remain on that service. Qualification requires separate, live accounts.

[Device access](docs/managed.md#device-sessions) uses a protected browser cookie or an installed app credential. A session must still have a matching active WorkOS identity. Devices can be reviewed and disconnected in Account & privacy.

[Personal entry](docs/managed.md#personal-entry) checks the current offer, reservation, paired session and private destination before setup. An unconfigured release build keeps enrollment closed. Inside the app, **Help** is in the tab bar. Urgent symptoms still trigger local warnings automatically.

[Service status](docs/managed.md#service-status) in Sharing choices and Inspect Sprite separates live mode, optional permission and delivery evidence. A missing receipt remains visible even when the local observation is saved.

[Sensitive actions](docs/managed.md#sensitive-actions) require fresh verification and a final review. Keep your removal reference. You can check it after signing out without reopening your account. [Removal status](docs/managed.md#removal-register) distinguishes clearing records, cleaning up memory, retiring the service and checking recovery copies. Operators can [recover a protected health database](docs/managed.md#private-recovery-copies) while preserving later exclusions.

To [export a history](docs/access.md#export-and-removal), choose **Export my history** in account controls. On the requesting device, reopen this screen to recover a pending download. The text timeline and JSON link current entries to earlier revisions. [Android Files](docs/mobile.md#saving-a-private-copy-on-android) and [Apple Files](docs/mobile.md#saving-a-private-copy-on-apple-devices) handle the installed apps’ private downloads.

[Account recovery](docs/managed.md#recovering-access) works from a clean device. Choose **Sign in** with the original account. HerSpace looks up the existing space before offering any setup. Recovery cannot reserve another space. Review your devices and remove a lost phone. Unsent entries stay on the original device.

The provisioning worker registers [scheduled preparation](docs/managed.md#scheduled-preparation) on the assigned Sprite. A private reminder can be prepared while clients are closed. Device delivery requires separate verification.

[Reviewed partner assignments](docs/managed.md#reviewed-connection-assignments) are checked against the organization and the owner’s own Sprite. All optional sharing starts off. A changed recipient requires fresh approval. In **Account & privacy → Sharing choices**, open a service and choose **Past approvals and copies** to check its original retention and removal instructions.

[Optional WorkOS activity audit](docs/managed.md#optional-activity-audit) is independent of account access. Only a matching authenticated log-stream event confirms delivery.

During setup, skip dates and leave the seven sharing choices undecided or decline all seven explicitly. [Check continuity across devices](docs/managed.md#personal-entry) using a newly created account.

[Urgent guidance](docs/clinical-safety.md) runs on a loaded device and the personal service. The English rules still require qualified review before personal use.

Local owner builds and the full test suite use Poppler’s `pdftoppm` for visit previews. Install `poppler` with Homebrew or `poppler-utils` on Debian or Ubuntu. The owner image includes it and the [Inter 4.1 print font](https://github.com/rsms/inter/releases/tag/v4.1) under the [SIL Open Font License](fonts/Inter-LICENSE.txt).

In a personal account, open **Review message** in Homegirl or History to check the saved wording. Editing a voice transcript retires its old reply. **Ask again** uses the saved text with current sharing choices. The original audio is never resent. Open a dated source to check the underlying observation or report. Mark an unsupported answer to hide it. Urgent guidance stays visible.

The bell on **Today** opens **Phone reminders and haptics**. It shows how far this device’s [local schedule](docs/mobile.md#phone-reminders-and-taps) reaches and how many requests still need a slot. An accepted request does not guarantee an alert will appear. Reopen the app after travel or a change on another device to reconcile the schedule.

In a paired account, **Today → Inbox** shows current updates even if you decline system notifications. Review a source, snooze a reminder or dismiss an update. Change categories in **Update preferences**. A notification opens a review only after the device and the current occurrence have been checked. An entry that needs help syncing stays on the phone that saved it.

Once a check-in has synced, choose **Use this check-in in a visit brief**. Review the selected entry, add any questions and choose **Preview one-page brief**. You can change your choices before you **Keep privately in Vault**. The saved copy stays private unless you separately choose a Box account and folder, review both files and confirm delivery.

Installed check-ins and movements use a [protected queue](docs/mobile.md#app-lock-and-private-entries). Disconnected entry requires an approved window and device verification. The default requires a connection. A receipt must match the captured entry before its pending copy is removed.

A history correction uses a stable [operation key and version](docs/spec.md#52-account-history-and-data-controls). Reconnecting refreshes the open record. Overlapping edits require comparison. Interrupted messages, recordings and uploads require a deliberate decision before another submission.

## Run the installed apps

The [mobile build guide](docs/mobile.md) covers HerSpace for iPhone and iPad under `ios/` and Android under `android/`. Both apps bundle the companion, open directly to first use, and restore a paired device on launch. Local debug builds use the fictional service started by `make mobile-preview`. Use a dedicated simulator or emulator and synthetic data. Use **Account & privacy → App lock** for device verification. During a connection loss the paired app can protect check-ins and movement entries locally. Open the pending count to check times and retry. Reconnect to open history after a restart. Tap the bell beside your greeting on **Today** for local alerts and optional taps. In Homegirl, **Test microphone** records an unsent clip for local review. Public distribution and personal enrollment remain closed.

## Try the website and web companion

The managed website reads public availability and support terms from `/availability.json`. It never requests a personal session. Choose **Sign in** or **Open web app** to open `/app`. The four tabs support direct links such as `/app#vault`. The [managed entry guide](docs/access.md#opening-the-companion) explains returning from hosted sign-in and protecting other open tabs. The download page withholds unverified and rehearsal packages.

### Local development

Use Node.js 24 or later, npm, and Make.

```sh
make setup && make dev
```

Open the local URL printed by Vite. It starts at [127.0.0.1:5173](http://127.0.0.1:5173) and picks the next available port if needed. The development launcher runs Vite and the Node API on loopback. It passes an allowlist of settings to its child processes and selects preview connectors. The default managed preview keeps pairing metadata and separate test databases in `./data/herspace.db-access/`. The test identities are available to anyone using that local preview. Do not use personal information.

Visit `/` for the interactive fictional phone, `/how-it-works` for the [data flow](docs/images/herspace-architecture.svg), `/privacy` for sharing choices and `/download` for availability. The website never fetches your dashboard. The local download page checks a release manifest and withholds unavailable builds. A browser shortcut opens `/app`.

Select **Open web app** to visit `/app`. Choose **Start privately** for the local pairing rehearsal. Select a fictional identity and give the device a recognizable name. Skip optional preferences to record a first check-in with no dates or estimates. **Reconnect my account** uses the same test identity on a second browser. In **Account & privacy**, review paired devices and their last use, remove a device or sign out. Only entries synced with the service can follow you to another device.

**Account & privacy** also lists each optional recipient and purpose. Turn off future transfers in **Sharing choices**. Removing old memory copies requires separate confirmation. **Export my history** prepares one private download for the requesting device. Choose readable text or JSON. Review **Box files & downloads** for copies that need separate action. Removing a single entry preserves the rest of the account. Closing it signs out all devices. Save the receipt and use **Check removal status** with the same fictional identity to see what remains. Simulated service responses cannot prove external erasure.

**Explore a sample** provides prepared interactions with Amara and Nadia. The sample can be reset or closed. It never accepts your own text, files or recordings. To run the separate editable developer example described below, use `HERSPACE_SURFACE=development make dev` and choose **Explore a sample**. Its database is `./data/herspace.db`.

- **Today** opens on Amara’s second cycle day in a fresh preview. Choose **Quick check-in** to record symptoms or tap the ring to log a period. The bell opts into generic browser reminders while the app is open.
- **Homegirl** accepts a typed message or a recording. Try “What helped my cramps last time?” or **Try sample voice**. Stop a test recording to listen locally, discard it or choose **Send recording**. The editable example uses a fixed transcript and a silent WAV. It cannot interpret your recording. The paired local preview offers text and check-ins only. Live speech requires Deepgram, microphone permission, and HTTPS or localhost.
- **Care** ranks activities using your phase or trimester, symptoms, and previous feedback. Start a timer, return to it from Care, then enter your pain score and whether it helped.
- **Vault** lets you switch modes, set a due date or last period, count movements, open extracted report text, and generate a visit brief. Choose Nadia from the profile menu for a week 18 pregnancy example. Desktop also has profile shortcuts and **Simulate Check-In**.

![Desktop phone companion in the evening theme beside the profile and reminder controls](docs/images/desktop.png)

## One person, one private Sprite

The intended deployment gives each person a dedicated, persistent Fly.io Sprite. One Node process serves the React app, HTTP API, and server-sent events. A SQLite database on the Sprite stores the profile, logs, conversations, records, and activity outcomes. A scheduler checks for upcoming periods, hydration, prenatal routines, and follow-ups after high pain scores. Quiet hours use the profile’s time zone. The [seven-day schedule](docs/spec.md#45-scheduling-and-delivery) is separate from due reminders. A connected client can replace its schedule after a snooze, a cancellation or a missed connection. The app can show notices while open. [Remote updates](docs/managed.md#private-notification-dispatch) require a separate device opt-in, a configured dispatcher and a supported system channel. Server dispatch does not confirm that an operating system displayed an alert.

Live mode sends selected data to external providers. [Sprites Connectors](https://docs.fly.io/flyctl/cmd/fly_sprites_connectors) hold provider credentials outside the Sprite. HerSpace calls the gateway with non-secret connection IDs. Review each provider’s permissions and data handling before using personal information.

| Provider       | Data and purpose                                                                                                                |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Box            | Medical documents in `/HerSpace/Records/` and paired PDF and Markdown briefs in `/HerSpace/VisitBriefs/`                        |
| Deepgram       | Recorded messages under 10 MiB for transcription and reply text for speech                                                      |
| Pinecone       | Profile-scoped memory of symptoms, activity outcomes, conversation summaries, and record highlights                             |
| Language model | The message, relevant history, and allowed activities for a structured response choice. HerSpace assembles the wording locally. |
| WorkOS         | Required AuthKit sign-in and recovery, plus consented Audit Logs without clinical content                                       |

Paired accounts start with optional sharing off. After authentication, tracking, built-in replies and local visit briefs must work without optional external content transfers. The [sharing controls](docs/access.md#optional-sharing) separate Box storage, transcription and playback, pattern recall, model replies, use of reviewed results and activity auditing. The two editable development profiles use simulated grants for demonstrations.

Open **Inspect Sprite** in the paired account’s advanced connection details or the developer toolbar. It reports runtime identity, SQLite size and row counts, the environment variable name check, and the latest 40 redacted connector traces. The check cannot certify disk contents, past environments, or credentials under unexpected names. In the developer example, **Verify Box Delete Protection** targets the fixed non-file ID `0`. A simulated 403 stays labeled `preview_mock`. Only a live connector response can verify a live refusal.

![Inspect Sprite with the runtime identity collapsed and the simulated Box refusal labeled](docs/images/inspect.png)

## Health and record limits

Choose **Quick check-in** to record bleeding or spotting separately from a period. A past pregnancy and a current pregnancy have different check-in choices. Reporting a current or possible pregnancy for today pauses estimates and period reminders without changing the timeline. Review these choices in **Vault → Your preferences**. Starting, pausing or ending pregnancy tracking keeps earlier periods in History.

HerSpace supports tracking, everyday comfort, and visit preparation. It does not diagnose conditions or prescribe medication. Automated checks can miss warning signs. **Do not wait for an app response before seeking urgent help.** Urgent reports replace routine suggestions with guidance to contact emergency services or the maternity team. A loaded companion checks selected warning signs immediately and typed text on submission, even if the save fails. Use **Get urgent help** at any time. While the alert is open, routine activities and reminders pause. Acknowledging a warning does not resolve symptoms. The [rule register](docs/clinical-safety.md) records which checks still need clinical review.

In **Vault → Add a private report**, choose a searchable PDF or UTF-8 text or Markdown file. Confirm the filename and size to keep the original and extracted text in your private space. This works with sharing off. **Save to Box** is a separate action for a selected private Records folder. Check the date label when you open a report. You can download the original to a private device.

In **Vault → Review Box access**, check the scope and recipient before continuing to Box. On return, confirm your account and separately allow file access. Choose private Records or VisitBriefs folders under HerSpace. Check the folder numbers and choose a report version to import. Reconnecting requires the same account. Disconnecting leaves local reports and previously saved copies in Box. See [personal Box setup and verification](docs/managed.md#personal-box-connection) for service prerequisites. Live sign-in and file transfer still require independent verification.

In **Vault → Appointments & checklists**, name a visit, choose a date and time zone, and optionally set a private reminder. Edit your checklist and questions, then select the dated entries to include. You can also start a brief without a visit, report or Box connection. Read the PDF and its text version before choosing **Keep privately in Vault**. Your checklist stays out of both files. If a page overflows, choose what to leave out. A changed entry, moved visit or cancellation calls for a new preview. Changing a visit leaves downloaded copies alone.

To share a kept brief with your private Box folder, open it and select **Save to Box**. Review the account, destination and both files before confirming. If delivery stops, reopen the same brief and check **Delivery details**. A retry compares the existing versions before sending any missing file. If a report changes, prepare a new brief. Removing your copy in HerSpace leaves the originals in Box.

In **Homegirl**, enable voice in sharing choices, then tap the microphone or hold it while speaking. **Start hands-free** keeps the controls available between turns. Pause to review and resume with the microphone off. Listen, trim, record again or discard. Only **Send recording** shares the selected audio with Deepgram. Ending the session or leaving the app discards unsent audio. Spoken replies have their own mute control.

Choose **Enable spoken replies** in Homegirl on the device you want to hear. Check your system audio output first. The mute control stops playback and turns off future speech across the account. A silent or failed playback leaves the written reply available. If the recording could not be assessed, type a message or use **Quick check-in** or the **Help** tab. Live recognition and speaker and headset playback still need device verification.

In **Account & privacy → Sharing choices → Recall past patterns**, open **Check latest job** to see the saved revision, Pinecone acknowledgment and the separate check of the remote copy. A pending or unavailable memory update leaves your saved entry in History. Enabling memory starts with newly permitted entries. It does not import earlier history. See [memory setup and reconciliation](docs/managed.md#personal-memory).

In **Account & privacy → Sharing choices → Assist with replies**, review the recipient, model and terms first. OpenRouter also names the approved downstream provider. Homegirl labels applied choices with the recipient and model. A built-in reply explains when assistance is off, unavailable or could not be verified. HerSpace uses the saved calendar, activity choices and reviewed results to supply the facts in a reply. See [model route checks](docs/managed.md#model-assistance).

Ask **Homegirl** about a past check-in or how you rated an activity. Tap a dated answer to open the entry in **History**. Homegirl labels a personal memory match and shows when it checked local history because memory was off or unavailable. A missing or uncertain match offers a check-in and access to History. A correction or removal retires the linked answer. Cleanup of a shared copy has its own receipt.

Open a report in **Vault** to compare each value with its original page and line. Correct, include or exclude each field. A printed flag and a comparison with the printed range are labeled separately. Check **Optional sharing** and confirm the included values and recipients if you want to use this review for memory or model assistance. Leaving both off keeps this review local.

If a check-in changes your pregnancy screening while your phone is waiting to sync, Homegirl pauses new replies and voice input. You can still type, read past messages and get urgent help. After sync, choose **Send message** or **Ask again** when you’re ready. Your draft stays in the open app and is never sent automatically.

While a check-in is pending, you can still edit earlier entries, record how care felt and prepare a visit. If your device detects an urgent concern, the warning also applies when you save. Your pending pregnancy answer stays out of those records and visit files.

Open **History** on Today for a calendar or list. Filter by entry type or tracking timeline. Choose a reported entry to inspect its original date and time zone, correct a value or remove it. Review the effect before saving. A changed entry on another device opens a comparison. Check-ins accept earlier dates. Vault also offers undated pregnancy tracking, optional reminders, a pause without a reason and a choice of whether to record an outcome, opt into support or return to cycle estimates.

The [history and report API](docs/spec.md#52-account-history-and-data-controls) supports dated corrections, removal and review of extracted values. A personal brief includes only reviewed results. Open a report in Vault to compare extracted values with their source lines. Confirm, amend or exclude each result. Optional memory and model use require separate choices for that report. Preview the one-page PDF locally before confirming a Box copy. A retry checks each existing file against the original preview and sends only the missing part. A content mismatch stops the transfer. Corrections mark older briefs out of date. Removing a report in HerSpace leaves the original under your control in Box and prevents it returning on sync.

The [export and removal API](docs/access.md#export-and-removal) lets a paired owner download a one-time JSON or text copy, remove memory copies separately, or close the account. Keep the receipt ID to check remaining work after sign-out. The local rehearsal uses fictional providers and cannot verify external erasure or backup expiry.

A check-in, movement, period, care action or reminder response carries a stable [event ID and capture time](docs/spec.md#53-repeat-safe-writes-and-schedule-reconciliation). Retrying the same request after a lost response recovers its original receipt. Local saves survive a failed optional memory transfer. If you see **Save not confirmed** on your phone, open the pending entry to review it. Choose **Sync now** to check the original save before entering it again.

A new check-in starts blank. You can record zero, leave a question unanswered or use **Prefer not to say** for specific questions. The ring opens optional date entry. **History** shows each check-in separately with its capture time, even if you add several on the same day. If a receipt is missing, keep the same details and retry to recover the original entry.

Open **History → Calendar** to see recorded days, estimates and planned reminders. Select a day to add an observation. Changes retain the recorded time zone. If two devices disagree, compare both versions, then review your edited fields on the latest version. You can reopen a conflicting draft until you close History. Prior versions are available for review while the entry exists.

Open **History → Patterns** for a local review of symptom selections and care feedback. Filter by dates or the days of a recorded period. Open the entries behind a count, including exceptions and skipped ratings. Pin a summary to the top of the timeline or dismiss it without deleting any entries. The review works with optional sharing off.

From **Today**, open an activity to see why it appeared, the steps and a quieter alternative. **Care** keeps one unfinished session. Pause it, extend it where available or take it over on a paired device. Finish early to leave optional feedback, or cancel to keep an unfinished entry in History. A skipped pain score stays blank. A report that something didn’t help lowers its priority. If an unsynced check-in pauses cycle estimates, you can still use eligible activities. New sessions leave out the estimated cycle phase.

Pregnancy tracking works without dates. In Vault, pause updates, adjust dates, turn on reminders separately or stop without giving a reason. A movement awaiting review on a phone stays in its original timeline. Compare it with History before deciding to keep it there or discard the phone copy. Personal weekly material is unavailable until [clinical review](docs/clinical-safety.md#weekly-material).

A web check-in remains in memory when you close the sheet. Resume and retry it before reloading or leaving. Only an alert marker and an opaque acknowledgement ID are kept in tab storage when available. A failed voice request cannot assess the recording. See [CDC maternal warning signs](https://www.cdc.gov/hearher/maternal-warning-signs/index.html) and [NHS guidance on changes in movement](https://www.nhs.uk/pregnancy/keeping-well/your-babys-movements/).

- Cycle estimates use the intervals between up to six recent period starts. Dates can shift. Do not rely on this calendar for contraception. See [Johns Hopkins Medicine on the fertile window](https://www.hopkinsmedicine.org/health/wellness-and-prevention/calculating-your-monthly-fertility-window).
- The [pregnancy tracking API](docs/spec.md#43-pregnancy-pause-and-recovery) supports undated tracking, revised dates, pause, a reason-free stop, optional recovery support and separate pregnancy histories. Weekly updates stop after week 42. A new pregnancy starts a separate movement count. The editable development profiles also have a quick mode switch.
- A supplied due date takes priority over an estimate from the last period. Weekly size comparisons are illustrations. See the [NHS due date guide](https://www.nhs.uk/pregnancy/finding-out/due-date-calculator/) and [Cleveland Clinic’s development overview](https://my.clevelandclinic.org/health/articles/7247-fetal-development-stages-of-growth).
- Follow your own care team’s advice. Activity references include NHS guidance on [period discomfort](https://www.nhs.uk/symptoms/period-pain/), [movement](https://www.nhs.uk/pregnancy/keeping-well/exercise/), [back discomfort](https://www.nhs.uk/pregnancy/common-symptoms/back-pain/), and [nausea](https://www.nhs.uk/pregnancy/common-symptoms/vomiting-and-morning-sickness/).
- Searchable PDFs and UTF-8 Markdown or text files are parsed locally. Image-only PDFs need a text layer. Flags use printed labels or the report’s own ranges. Verify values against the original with a clinician. [MedlinePlus explains why reference ranges vary](https://medlineplus.gov/lab-tests/how-to-understand-your-lab-results/).
- The Box adapter allows up to 50 MiB including multipart headers for uploads and 64 MiB for downloads. Paired visit briefs appear once and stay out of lab indexing. Preview file storage is in memory. Extracted records and generated brief text persist in SQLite. Download the PDF when you generate it. See [Fly’s connector catalog](https://fly.io/sprites/ecosystem/) and [Box multipart uploads](https://developer.box.com/guides/uploads/direct/file).

## Verification

| Command                                          | Checks                                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `make ci`                                        | Prettier, strict server and client type checks, offline Vitest suites, and the production build                                                                                                                                                                                   |
| `make test TEST=test/server-api.test.ts`         | One focused integration suite                                                                                                                                                                                                                                                     |
| `node scripts/check-browser.mjs`                 | After a build, check public pages, the download manifest and the companion in installed Google Chrome for both themes at 375×812 and 1440×900, synthetic microphone input, timers, urgent responses, reminders, PDFs, keyboard navigation, accessibility scans, and layout checks |
| `node scripts/check-browser.mjs --update-images` | Repeat the browser checks and refresh the documentation captures from isolated preview databases                                                                                                                                                                                  |

The browser checks use Playwright Core and axe-core. Automated checks cover common accessibility issues. Manual assistive technology testing remains important. [Newsreader](https://fontsource.org/fonts/newsreader) and [Inter](https://fontsource.org/fonts/inter) are bundled locally with their licenses.

When running simulators on the same machine, use `make ci TEST=--maxWorkers=3 RELEASE_WORKERS=3` to limit concurrent Vitest workers and release test files. This runs every suite with its original time limits.

## Access and deployment boundaries

Run `make test TEST=test/access.test.ts` to exercise the [local account and sample service](docs/access.md) with two fictional owners. The default companion opens on the local account and sample choices. The access service uses a separate database and a fresh private destination per test owner. Keep local examples fictional.

Start with a private Sprite, Node.js 24+, a writable durable data directory, and an isolated provider account or namespace per person. Set the main service’s URL authentication to private and restrict access to the intended owner. [Fly’s service guide](https://docs.fly.io/sprites/concepts/services) covers registration and URL access. The local process binds to loopback. The current entry point refuses live and personal startup. Environment settings alone cannot enable enrollment. A deployment adapter and identity configuration must be reviewed and tested before registration. The protected service rejects seeded demo databases.

Run `make setup && make ci` in the project directory. The table lists intended deployment settings for a future authorized runtime. Provider credentials belong in the organization’s connector configuration.

| Setting                                                                                                  | Value                                                                                           |
| -------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `HERSPACE_CONNECTOR_MODE`, `HERSPACE_DEMO_MODE`                                                          | `live` and `false`                                                                              |
| `HERSPACE_DB_PATH`                                                                                       | `/data/herspace.db`                                                                             |
| `HERSPACE_BOX_CONN_ID`, `HERSPACE_DEEPGRAM_CONN_ID`, `HERSPACE_PINECONE_CONN_ID`, `HERSPACE_LLM_CONN_ID` | Required integration configuration, individually scoped and subject to user grants              |
| `HERSPACE_LLM_PROVIDER`, `HERSPACE_LLM_MODEL`                                                            | `openrouter`, `openai`, `anthropic`, or `google-gemini`, and a model supported by that provider |
| `HERSPACE_PINECONE_INDEX`, `HERSPACE_PINECONE_INDEX_KIND`                                                | Defaults to `herspace-memory` and `documents` with integrated embeddings on the `text` field    |
| `HERSPACE_GATEWAY_BASE_URL`                                                                              | Defaults to `http://sprite.internal/v1/gateway` for Sprites 2                                   |

For Pinecone, see [document upsert](https://docs.pinecone.io/reference/api/2026-10/data-plane/upsert_documents) and [semantic search](https://docs.pinecone.io/reference/api/2026-10/data-plane/search_documents). With a compatible vector index, set the kind to `vectors` to use [Pinecone inference](https://docs.pinecone.io/reference/api/2025-10/inference/generate-embeddings) through the gateway.

The required WorkOS audit integration uses a custom API connector targeting the WorkOS API, `HERSPACE_WORKOS_CONN_ID`, and `HERSPACE_WORKOS_ORG_ID`. The release requires WorkOS for [identity verification](https://workos.com/docs/reference/authkit/session-tokens/access-token) and [audit events](https://workos.com/docs/reference/audit-logs/event/create). Configuring WorkOS alone does not bind a device. Public health returns only liveness and provider mode.

The [deployment target](docs/spec.md#31-sprite-runtime) is a private service listening on the Sprite’s assigned port. Check `GET /api/health` and inspect the live service. The [private service verifier](docs/managed.md#private-service-verification) separates read-only observation with `make sprite-check` from explicitly authorized storage checks. A health response alone is insufficient. Verify storage across sleep and wake, scheduled check-ins, actual gateway policies, and provider round trips separately before relying on live behavior. The in-process scheduler runs while the service is awake.

See the [implementation specification and API contract](docs/spec.md#5-http-api-contract) for request bodies, return fields, and safety rules.
