# Everyday use and device acceptance

[Product](spec.md) · [Required services](production.md) · [Safety register](clinical-safety.md) · [Account controls](access.md)

These are requirements for a release. Screenshots in the README show the existing visual language. Keep Today, Homegirl, Care and Vault, the cycle and pregnancy rings, botanical illustrations, voice orb, typography, warm linen and evening palettes, bottom navigation, existing sheets and familiar interaction patterns. Add necessary states using those components. Keep the same navigation when dates, permissions or connections are absent. Never fill an empty space with somebody else’s story.

## A first week

### First morning

A new user signs in from the installed application. She skips dates, declines every optional purpose and opens Today. The ring explains that dates have not been added. No estimated phase, pregnancy week, mood, hydration count, remembered activity or lab result appears. She can still check in, browse eligible activities, ask for help and change preferences. Skipping setup leaves the goal unanswered and opens everyday wellbeing with both calendars off. On Today, tap the tracking title to choose a different goal. A check-in that says “Pregnant now” can pause period estimates. Starting a pregnancy timeline is a separate, explicit choice after saving. A user who is unsure keeps access to check-ins without starting a pregnancy timeline. Distinguish missing answers from zero and “prefer not to say”. Offer a secondary route for date entry without forcing it.

On Today, optional features can be expanded or dismissed. Opening a feature explains what the provider receives and how long it keeps the data. No transfer is authorized by opening the explanation. Skipping sharing requests during setup declines optional sharing. Changes can be made under Account & privacy.

A quick check-in has a visible date, current episode if applicable, mood, energy, discomfort, sleep, hydration, selected symptoms, cravings and free text. Save only supplied observations. A deliberate second entry is distinct. Prevent a repeated tap from counting a movement twice. Show “Saved on this phone”, “Saved to your space” or an actual error according to the receipt. Keep a pending indicator until accepted. Explain which optional processing is still underway.

### Later that day

A person starts Care from Today. Show the reason for the recommendation and the current activity's duration, steps, accessibility alternatives and stop control. Filter by reviewed eligibility and current episode before every start and resume. Run the timer from an accepted start and a monotonic local clock. Preserve pause, elapsed time and unfinished state through background and lock. On another device, offer to continue the same session. Never start a second timer silently. A late completion updates the same record. A skipped rating stays missing.

Capture optional before and after values, whether the person reports it helped, and a note. A canceled session remains distinguishable from a completed one. If she reports it did not help, stop prioritizing that activity solely because it was frequent. If the care context changes, recheck eligibility before resuming and preserve her prior notes. An urgent state takes priority over timers, comfort prompts and speech.

### A return visit

Homegirl can answer a question about a previous occasion with a concise, dated reference when one exists. The source opens the correct day and exact record. A personal pattern shows the number of eligible entries, date range, exceptions and source links. Use comparable episodes and explicit feedback. Do not infer causation, effectiveness or a diagnosis. One note can support “you recorded this once”. It cannot establish a pattern. No match is a useful result. Offer to log an observation or browse history.

With transcription enabled, the user records, reviews and deliberately sends a turn in her own words. She can correct a misunderstood transcript and see whether it changes the supporting evidence. With transcription declined she can type. The app identifies a built-in response, a personal history match and an externally assisted response accurately. An unavailable service never returns a prewritten transcription. A shared device should not speak without the user's playback choice.

### A changing timeline

The calendar distinguishes observed days, estimates, planned reminders and unavailable information. Select a day, review the underlying entries, add a missing observation, correct an error and inspect the changed future schedule before closing. Explain uncertainty when history is sparse or irregular. With no valid starting date, suppress calculated days. Keep the reported date and time zone after travel. A correction updates the original record version, dependent suggestions, reminders, eligible memories and future visit preparation.

Pregnancy tracking starts explicitly, with or without dates. Present weekly material only in the supported range and only for approved content in the selected locale. A person can update dates, log individual movements, record a concern independently, pause, end without explaining, choose quiet recovery or start another episode. Hide obsolete celebratory content and cancel affected reminders. An old queued movement belongs to its original episode. A conflicting entry requires a clear decision and must never inflate the new total. Apply the [safety rules](spec.md#44-clinical-safety) independently of display preferences.

### Preparing for an appointment

In Vault, choose **Appointments & checklists** to save a visit without opening health records. The checklist stays private. Add questions before or after saving. Tap **Edit** to move the appointment or change its reminder. Include appointment details only by choice. **Add records to brief** opens record selection. **Prepare a visit brief** also works without an appointment. The preview shows readable text first, with **View PDF** for the one-page layout. Back returns to the same choices.

Vault lets someone add a searchable report from the device or their connected Box account. Show the source date, filename, version, original text, value, units, report flag and source line. An unreadable or uncertain field remains unconfirmed. Amend, confirm or exclude each item. Keep the original untouched. A changed source requires another review. Product-suggested questions are editable. The owner can also write her own questions without an uploaded report.

Choose a date range and whether to include periods, pregnancy history, symptom changes, reported care outcomes, confirmed values, questions and next appointment details. Show a readable one-page PDF and an accessible text or Markdown equivalent before saving. Identify excluded or overflowing material and ask what to prioritize. Never silently truncate facts or shrink below readable size. Support a local brief with no Box grant. Offer an explicit save of the exact approved versions to Box. Keep partial failures visible. Corrections mark old versions stale and require a fresh preview. No automatic delivery to a clinician.

### Leaving, returning or changing phones

Pair a second device with the same verified identity. It receives accepted history, current grants and the current schedule. Unsent drafts remain on their original device. Revoke the old device, inspect access status, export selected history and confirm any deletion separately. A closure receipt can be recovered after sign-out without giving access to the records again. Switching account, URL or tracking episode never silently reroutes pending work.

## Personal agent behavior

| Trigger                 | Autonomous work within grants                                                                   | Owner decision                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| New observation         | Validate, save once, update current summary and reconcile eligible follow-ups.                  | Correct or remove the source, change timing or dismiss.                     |
| Care outcome            | Record the outcome, recompute personal relevance and queue permitted memory updates.            | Inspect why an activity returned and remove a memory or source.             |
| Planned appointment     | Prepare a private checklist and flag changed evidence.                                          | Select details, edit questions, approve the brief and choose a destination. |
| New Box version         | Report the change and suspend reliance on old extracted values.                                 | Review, exclude or import.                                                  |
| Scheduled wake          | Reconcile overdue and upcoming events, suppress obsolete actions and prepare permitted updates. | Snooze, pause a category, change schedule or switch off.                    |
| Grant or episode change | Cancel incompatible jobs, clear suggestions and invalidate stale material.                      | Decide whether to remove existing remote derivatives.                       |

Give every background action a source, timestamp, status and explanation in context. The normal experience should never require opening the technical inspector. Do not automatically diagnose, change the person's reported observations, share a document, enroll another service or contact anyone.

## Alerts and time

Use the [schedule rules](spec.md#45-scheduling-and-delivery). Every entry has an owner, logical occurrence ID, revision, responsible producer, due instant, expiry and eligible devices. Keep in-app status available even if system permission is denied. Keep lock screens generic, for example “You have an update in HerSpace”. No pregnancy, cycle, symptom, care, result, reminder category or speaker details before verified unlock. Urgent guidance is immediate on the active device. A delayed push cannot provide an emergency response.

| ID  | Trigger                                                            | Action and cancellation                                                                                                                |
| --- | ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| N01 | Owner-enabled period preparation                                   | Open calendar. Replace when dates change and stop on pregnancy, pause or opt-out.                                                      |
| N02 | Hydration or daily check-in routine                                | Open the relevant entry. Skip expired days and respect quiet hours.                                                                    |
| N03 | Eligible follow-up after an accepted observation                   | Reopen the source. Deduplicate retries and cancel when the source is removed, corrected out of scope or superseded by urgent guidance. |
| N04 | Pregnancy milestone or self-selected prenatal routine              | Open the current episode only. Cancel on pause, end, date change or beyond-range state.                                                |
| N05 | Appointment preparation                                            | Open the private checklist. Edit or cancel the appointment once across devices.                                                        |
| N06 | User-started care interval ends                                    | Show stop or outcome entry. Pause, cancel, transfer or finish once.                                                                    |
| N07 | User-requested brief, report or export becomes available           | Open a protected review after verification. Expire stale or downloaded copies.                                                         |
| N08 | Consent, device, access or removal changes                         | Open the current access state or a separately verified receipt. Never reopen a closed account.                                         |
| N09 | Locally saved work needs intervention                              | Show the pending queue on its own device. Keep silent during repeated transient failures. Clear only on resolution.                    |
| N10 | User-approved routine review or personal pattern becomes available | Provide dated sources after unlock. Suppress on missing evidence, pause or withdrawal.                                                 |

Known local occurrences use the OS schedule. Server-originated updates require remote delivery through a dedicated dispatcher with opaque references. Use APNs for Apple and FCM for Android. Support opt-in Web Push where available and foreground events plus inbox everywhere. Keep device registration separate from health records. Never deliver sensitive details in payloads or through activity tracking. Suppress a remote duplicate for a locally scheduled occurrence at the same revision. If a device is unreachable, reconcile changes on reconnect. Older disconnected devices may still fire a generic reminder. Reauthorize before showing details or applying any action.

Handle muted channels, denied permission, time-zone changes, DST, quiet hours, revoked sessions, lost push registrations, overdue actions, device reboot and disabled background refresh. Keep distinct timestamps for intended time, registered, dispatched, device observation and user action. The [Capacitor push interface](https://capacitorjs.com/docs/apis/push-notifications), [Apple delivery guidance](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app) and [FCM documentation](https://firebase.google.com/docs/cloud-messaging) inform implementation. Do not promise an exact-time alarm or guaranteed remote wake.

## Required surfaces

- **iPhone.** Use the existing bundled companion. Test smaller screens, safe areas, VoiceOver, physical microphone and speaker routes, lock, actual background transitions, authorized alerts, haptics, recovery and a signed upgrade. A cold launch with no connection still offers help. Only approved, locally protected offline functions remain available.
- **iPadOS.** Provide a supported installed tablet layout within the Apple target. Preserve the same four tabs, rings and sheets. Offer comfortable side-by-side history and detail or report and brief comparison where width allows. Collapse to existing phone interactions when narrow. Test keyboard, touch, portrait, landscape, resize, protected multitasking and an actual device installation.
- **Android.** Keep the same bundled experience. Test Back, file picker permissions, TalkBack, microphone interruption, notification channels, biometrics or passcode, low storage, process death, battery restrictions, reboot and a signed upgrade on physical hardware.
- **Full web companion.** Every primary personal task must work from a blank account without a phone. Include sign-in, browser audio, private report import, revisions, consent, settings, export, removal, account recovery and accessible viewing. Test desktop and mobile browsers. A loaded offline page can offer help and a retryable form. Do not claim that browser drafts survive tab closure. Warn before leaving with unsaved work.
- **Public site.** Preserve existing marketing art, type, layout and four informational pages. Direct people to genuine sign-in and verified distribution channels. Present honest availability, data handling, clinical boundaries and support contacts. Keep reviewer examples separate from enrollment and remove all test-account calls from the production visitor path.

Verify the same workflows on both existing themes with magnification, large text, keyboard navigation, reduced motion and screen reader output. A new account, withdrawn service, stale report, lost connection and urgent warning all need legible states. Keep focus, scroll position, device privacy and the selected owner intact on return. UI approval applies to the current design language. It never justifies retaining misleading sample values.
