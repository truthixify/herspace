# HerSpace on iPhone, iPad and Android

The Swift and Kotlin projects bundle the React companion as `xyz.herspace.app`. They launch without a website URL. The personal build keeps enrollment closed until the managed service is available. Urgent warnings are available locally. A returning phone verifies the saved device session before requesting the owner's records. A failed connection check offers a retry.

While the app checks access and loads saved entries, it shows **Opening HerSpace…** once. The dots animate without moving the label. Buttons and other progress messages use the same dots. With reduced motion on, the dots stay still. An interrupted start offers a retry.

After sign-in, **Your choices** on Today offers the available optional services. Tap a use to see who receives what, how long they keep it and how to stop. Approve or decline each use separately, or choose **Not now**. You can keep using the app with everything off. Document uses appear only after their related service is on. Review any choice later in **Account & privacy**.

HerSpace remembers what it has shown on this installation. **Review changes** brings back a use if its terms change. A routine connection renewal preserves your choice. If HerSpace cannot verify the service, sharing pauses until it can check again. Declined and withdrawn uses stay off.

Microphone access is offered after you allow voice. Notifications are a separate choice on each device. The system asks for permission only after you choose to continue. Neither choice starts a recording, schedules a reminder or turns on remote updates. You can change system permissions in device settings.

In **Homegirl**, the message field spans the row with **Send** on the right. The tabs move out of view while the software keyboard is open. Tap an empty area or drag down from the message field to hide the keyboard and bring the tabs back. Either gesture keeps the draft. A hardware keyboard can dismiss editing with Escape. On iPhone and iPad, the VoiceOver escape gesture also ends editing.

Open **Reply details** to see how a particular reply was made. Earlier replies retain their original details. If sharing needs a new review, use the review button in the conversation without leaving your draft. Model assistance, memory and voice each have their own choice.

Open **Account & privacy → Devices** to see paired devices, their last use and which one you’re using. **Back** returns to the device count in your account. Removing another device requires fresh verification and confirmation. To disconnect this one, sign out.

The installed app follows the device’s light or dark appearance. It also checks for changes when you return from another app. The privacy screen covers your records while HerSpace checks that it can show them again. Only the tab bar contains **Help**. Open it to read local guidance and reach app support. Startup, authentication, lock and connection recovery have no separate Help button. Reports of urgent symptoms still bring up guidance immediately. Use the bell beside the greeting on **Today** for reminders and haptics. **Account & privacy** in the top corner opens device and privacy settings. The website keeps its separate appearance control.

The personal app includes urgent guidance in its opening document. If the first script fails, emergency guidance is already in the page. It needs no account or network request. **Try again** reloads the companion. The splash screen clears after 1,200 ms even if the script never starts.

On iPhone and iPad, the launch image stays in place while the local page opens. If the page stalls for two seconds, **Try again** reloads it.

On Android, if the first page stalls, **Try again** restarts the screen. If Android cannot create the WebView or its renderer stops, a native screen displays emergency guidance. **Try again** reopens HerSpace without clearing saved data. If WebView is unavailable, check that Android System WebView is enabled and up to date. A renderer failure can lose changes you haven't saved.

Choose **HerSpace** for a personal account. The installed app uses WorkOS for sign-in. A screen offering an identity picker belongs to a development installation. Keep development installations on a dedicated test simulator. The launchers use separate names and local link schemes.

| Application               | Bundle or package ID           | Local scheme     |
| ------------------------- | ------------------------------ | ---------------- |
| HerSpace                  | `xyz.herspace.app`             | `herspace`       |
| HerSpace Dev              | `xyz.herspace.app.development` | `herspace-dev`   |
| HerSpace Debug on Android | `xyz.herspace.app.debug`       | `herspace-debug` |

## Build a local copy

Use Node 24+, npm and Make. The root lockfile pins Capacitor CLI, core, Android and iOS at 9.2.1 with App, Splash Screen and Preferences at 9.0.3, Local Notifications at 9.0.1 and Haptics at 9.0.0. System bars use Capacitor core and Android window insets. Install the [supported toolchains](https://capacitorjs.com/docs/updating/9-0) for the target platform.

- Android requires JDK 21, SDK 37 and build tools 37. Set `ANDROID_HOME` and `JAVA_HOME`. The minimum Android API is 26. Use an up-to-date Android System WebView.
- iOS uses Xcode 27 or newer, Swift Package Manager and a minimum deployment target of iOS 16. Local simulator checks also ran on Xcode 26.2. Use the supported toolchain for release testing.

```sh
make setup
make mobile-sync
```

Sync builds the personal client, checks its emitted files, updates both native projects and verifies each copy. The website and local identity adapter have separate build targets. Each release build checks the asset inventory before packaging. A development sync cannot be signed as a release. Use `make mobile-sync` to restore the personal assets.

For local development only, run `make mobile-preview` in a separate shell. The service uses loopback and separate fictional records. Use only invented information. The development bundle ID on both platforms is `xyz.herspace.app.development`. The production app ID is `xyz.herspace.app`. Development builds do not connect to deployed services.

For a personal iOS simulator build, use `make ios-simulator` and select `Release-iphonesimulator/App.app`. Use `make android-apk` with the approved signing configuration on Android. Set the managed origin and verified link origin for the installation before the build. A personal build with missing configuration keeps enrollment closed.

### Android emulator

In a second shell select your dedicated test emulator from `adb devices`. Set `ANDROID_SERIAL` to its serial. The debug network policy permits cleartext to the device loopback only. The reverse mapping connects that address to your computer.

```sh
make android-development
adb -s "${ANDROID_SERIAL:?}" reverse tcp:8096 tcp:8096
adb -s "$ANDROID_SERIAL" install -r android/app/build/outputs/apk/debug/app-debug.apk
adb -s "$ANDROID_SERIAL" shell am start -n xyz.herspace.app.development/xyz.herspace.app.MainActivity
```

For the personal client in a local debug APK, run `make android-debug`. Its ID is `xyz.herspace.app.debug`. It contains no development sign-in.

### iPhone sign-in before installation

Run `node scripts/ios-release.mjs --check-app "$APP_PATH"` on the signed device app before installing it. For a connected build, this checks both the signed `applinks` and `webcredentials` entries against the configured return host. Check the same app ID in both sections of that host’s association file. A successful install alone cannot confirm that iOS can open the return link.

For the [restricted iOS authentication session](managed.md#restricted-ios-authentication-session) check only, use a locally signed Release build with the `HERSPACE_RESTRICTED_AUTH` Swift condition and the approved time-limited service. Run `node scripts/ios-release.mjs --check-restricted-app "$APP_PATH"`. Choose **Sign in**. Closing the sign-in sheet should leave the app signed out and ready to retry. Completing hosted sign-in should dismiss the sheet automatically, show **Your account was verified**, and open the existing space’s device confirmation or wait for approval to create a new space. Relaunching with a valid device session should reopen that same space without another sign-in prompt.

### iPhone simulator

Use `xcrun simctl list devices available` and set `IOS_SIMULATOR_ID` to a booted test iPhone. The simulator target uses local ad hoc signing for Keychain access. Disabling signing can prevent the simulator from creating the device session.

```sh
make ios-simulator-development
xcrun simctl install "${IOS_SIMULATOR_ID:?}" ios/DerivedData/Build/Products/Debug-iphonesimulator/App.app
xcrun simctl launch "$IOS_SIMULATOR_ID" xyz.herspace.app.development
```

For the personal client run `make ios-simulator` and select `Release-iphonesimulator/App.app`. The simulator build does not qualify as a signed iPhone or iPad distribution build.

To interrupt the first local document on a test simulator, run `make ios-simulator-test IOS_TEST_SELECTION=-only-testing:HerSpaceUITests/InterruptedOpeningTests`. This builds the separate development app and checks the native retry control, a return from Home, large text, rotation and recovery. Release builds don’t include the launch switch that interrupts WebKit.

Use `make ios-simulator-entry-test` without service origins to check the closed installation. For an approved live check, use a dedicated signed-out iPhone or iPad simulator with working domain associations. Set the release service and return origins, `IOS_SIMULATOR_ID` and `IOS_DERIVED_DATA`, then run `make ios-simulator-signin-test`. This test opens the hosted email form in a system sheet, cancels and retries. It does not submit account information. Separately verify the owner’s return to the installed app, provisioning and relaunch.

To exercise the installed Release app without a live account, set `IOS_SIMULATOR_ID` to an available iPhone or iPad simulator. The test reads its model and OS version, creates a temporary simulator and removes that copy afterward. Use Xcode, OpenSSL 3, Poppler and the local `desktop-linux` Docker Desktop context with `127.0.0.1:443` free. The test trusts a one-day certificate for `access.localhost` on the temporary simulator only.

```sh
make managed-image-check
HERSPACE_LOCAL_REHEARSAL=1 IOS_SIMULATOR_ID="${IOS_SIMULATOR_ID:?}" \
  node --import tsx --test --test-reporter=tap test/managed-ios-installed.mjs
```

The test uses the native system authentication session, Keychain, local access service and private database. The identity provider and Box transport are isolated test fixtures. The checks cover unavailable service, a signed-out screen without tab controls, guidance inside the Help tab, cancellation, automatic return, pairing, a saved check-in, a one-page brief, relaunch, folder selection, canceled delivery, explicit approval and comparison of both files. Live WorkOS, verified links and actual Box files need separate checks.

To check the restricted session on a dedicated iPhone simulator after syncing the approved origins, run the following. The device test opens a loopback redirect. The interface test opens the hosted email form, cancels and checks that the app offers sign-in again.

```sh
xcodebuild -project ios/App/App.xcodeproj -scheme App -configuration Release \
  -sdk iphonesimulator -destination "id=${IOS_SIMULATOR_ID:?}" \
  -derivedDataPath "${IOS_DERIVED_DATA:?}/RestrictedTests" CODE_SIGN_IDENTITY="-" \
  NODE_BINARY="$(command -v node)" -parallel-testing-enabled NO \
  'SWIFT_ACTIVE_COMPILATION_CONDITIONS=$(inherited) HERSPACE_RESTRICTED_AUTH' \
  -only-testing:HerSpaceDeviceTests/RestrictedSignInTests \
  -only-testing:HerSpaceUITests/ConnectedEntryTests test
```

On a dedicated signed-out simulator, `make ios-simulator-test` pairs the fictional June account, opens Today, terminates and relaunches the app, checks restoration and signs out. Run with the preview service active. To check system light and dark appearance, urgent help, the device controls and a relaunch, select `HerSpaceUITests/CompanionTests/testDeviceAppearanceAndHelp` on the dedicated simulator.

## Adding a private report

Open **Vault**, choose **Add a private report**, then **Choose a file**. You can cancel and reopen Files without losing your earlier choice. HerSpace checks the file type and upload size on the device. It holds the selected version until you close the form or choose another file. If the source changes, choose the new version before saving. **Keep in my private space** sends the selected version to your own space. It leaves Box and the other optional services off for this import.

Check the original, date, source line, unit and any printed flag. Choose whether to include, correct or exclude each result. **Save review** keeps the original intact. If you change a decision, save the review again before using those results in a brief.

For an isolated check with invented reports, leave port 8096 free and run each test separately. Use a dedicated signed-out simulator or emulator with no personal files.

- Set `IOS_SIMULATOR_ID` and open Files on the local device. Run `node --import tsx --test test/report-ios-installed.mjs` with Poppler installed.
- On Android, use the development APKs and emulator settings under [Phone reminders and taps](#phone-reminders-and-taps). Run `node --import tsx --test test/report-android-installed.mjs`.

Both checks open the system picker, cancel, retry and compare the saved PDF with the original. They relaunch the app, reopen the report, correct a result, exclude another and check which results appear in the saved text and PDF. They also check that no provider jobs were created.

## Starting a visit brief from an entry

After a check-in syncs, choose **Use this check-in in a visit brief**. You can also open an entry in **History** and choose **Use this entry in a visit brief**. The form starts on **My selections** with that revision checked. The count shows how many entries are left out. Change **Show entries** to **All categories** to review or add other records. If a record has changed, compare the latest entries before preparing the brief.

From a saved report review, tap **Choose results for a visit brief**. **This report** shows the eligible results from that review with every box unchecked. Select only the results you want to include. If you change the review on another device, the old preview closes when the change arrives. Your questions remain available under **Change selection**.

Choose **Preview one-page brief** to read the page and its accessible text. **Keep privately in Vault** saves the reviewed copy. Sending files to Box requires a separate approval.

Reconnect before downloading a kept brief. HerSpace checks that the text and PDF still match the copy you reviewed and that no source has changed. If you corrected an entry on another device, you can still read the earlier brief in Vault. Prepare a new brief to download or share it. Removing a source clears the affected brief’s text and PDF when each device syncs. Files you already saved outside HerSpace stay where you put them.

For an Android check, use a dedicated signed-out emulator with Files set to local Downloads and the development app and test APKs described under [Phone reminders and taps](#phone-reminders-and-taps). Leave port 8096 free on the host with no reverse mapping. With `pdfinfo` and `pdftotext` installed, run `node --import tsx --test test/visit-android-installed.mjs`. It compares the exported file with the approved page, including cancellation and a restart before confirmation. The test removes its own two files from the emulator.

For a cross-device check, also boot a dedicated iPad or iPhone simulator and set `IOS_SIMULATOR_ID` to its identifier. Run `node --import tsx --test test/visit-cross-device-installed.mjs`. The two development apps use one isolated local account. While Android awaits confirmation in the brief, the Apple app corrects its source in History. Both apps must show the outdated warning, the original page must remain intact and neither Android file may contain data. The Apple app then removes the test entry. Both views must clear the text.

With the same two virtual devices, run `node --import tsx --test test/tracking-cross-device-installed.mjs`. The Android app asks about the next period. Choosing an uncertain pregnancy status on the Apple device should withdraw that estimate on both devices. The test interrupts the Android refresh, opens urgent help with a draft still unsent and retries through History. The original message remains in History. Signing out requires a separate choice to discard the draft.

For a separate interrupted-save check, enable TalkBack and touch exploration on the dedicated emulator, finish reader setup and leave the development app signed out. Run `node --import tsx --test test/tracking-android-installed.mjs`. A loopback relay drops replies after the service accepts the check-in. The test uses accessibility actions and checks the alert, retry, paused estimates, explicit resumption and a past-year answer after resumption. These tests use temporary directories and invented entries. They do not contact Box. Verify spoken output separately.

To check appearance and text resizing on the same dedicated emulator, turn off TalkBack, use the default system font size and start with a fixed light or dark display. Run `node --import tsx --test test/font-android-installed.mjs`. The appearance checks launch in both modes, open urgent help and switch modes with a draft still open. They check that the reminder bell is available only on Today, including after relaunch. They restore the original appearance. A separate check temporarily sets the emulator’s system text size to 160% during an open check-in, restores it and verifies that discarding the answers sends nothing. HerSpace keeps the form open and adjusts the layout without applying a second text zoom.

## Comparing files on iPad

In **Vault**, open a current report or a kept visit brief. Choose **Compare with a visit brief** or **Compare with a report**, then select the second file. Each reading area scrolls independently. Narrow windows stack the two files. The selection stays in the sheet while you resize. Tab moves between controls and reading areas. Escape returns to the original file. If a source changes, prepare a current brief before comparing it.

## Saving a private copy on Apple devices

Choose **Download original** on a report, **Download one-page PDF** on a current visit brief, or **Export my history** in account controls. Choose a private location in [Files](<https://developer.apple.com/documentation/uikit/uidocumentpickerviewcontroller/init(forexporting:ascopy:)>). A folder may sync to other devices. The saved copy is outside HerSpace. Manage and remove it in Files. A history download uses its single-use request even if you cancel the picker. Verify again to request another copy.

The Apple app binds each transfer to the paired service, account and device. A change to any of them cancels the transfer. It writes bounded chunks to a temporary folder with complete file protection and excludes the folder from backups. It checks the final length and digest before opening the system picker. The picker uses a generic name. The app clears temporary bytes after a choice, cancellation or background interruption and checks for leftovers at launch. An interrupted save cannot confirm a destination. Check the chosen folder before retrying.

On a dedicated simulator with no service origins, run `make ios-simulator-entry-test IOS_TEST_SELECTION="-only-testing:HerSpaceUITests/PersonalEntryTests -only-testing:HerSpaceDeviceTests"` for the signed-out screens, accessibility audit on iOS 17+, protected drafts and transfer checks. Repeat with larger Dynamic Type settings. Verify the final file and user cancellation separately on a physical device.

To compare a saved page with the approved preview, boot a dedicated, signed-out simulator with Files showing the local device. Set `IOS_SIMULATOR_ID`, leave port 8096 free and run `node --import tsx --test test/visit-ios-installed.mjs` with Poppler installed. The test creates its own local folder, runs the installed development app with an invented entry, checks picker cancellation, saves the PDF, signs out and verifies its contents. It removes its test folder afterward.

## Saving a private copy on Android

Choose a download from Vault or **Export my history**. Pick a private location with the [Android file picker](https://developer.android.com/training/data-storage/shared/documents-files#create-file). Files creates an empty document. Return to HerSpace, unlock if prompted and choose **Save to selected file**. Cancelling before confirmation leaves an available history export unused. A folder may sync elsewhere. Check for an empty or partial file after cancellation or interruption.

The selection stays in memory for five minutes, scoped to this account, installation, record and format. The app stages up to 64 MiB in memory and checks the length and SHA-256 digest. It checks that the new document is empty and [opens it through the content resolver](https://developer.android.com/reference/android/content/ContentResolver) for writing and readback. A provider that cannot confirm the bytes cannot yield a confirmed save. The app requests no broad storage access.

## App lock and private entries

Open **Account & privacy → App lock** to enable [iOS authentication](https://developer.apple.com/documentation/localauthentication/logging-a-user-into-your-app-with-face-id-or-touch-id) or [Android authentication](https://developer.android.com/identity/sign-in/biometric-auth). The default is off. Choose immediate, one minute or five minutes after leaving. A cold launch always locks when enabled. Use the phone’s enrolled biometrics or its screen lock. Cancelling leaves the lock screen and urgent help available. The app covers the switcher in either theme even with app lock off.

Open **Account & privacy → App lock → Offline entries** to check whether a disconnected save is allowed and when access ends. The service must explicitly authorize a time window after a successful session check. Without that approval, reconnect before saving. A connected check-in can stay open while you retry.

If sign-in succeeds while your journal is unreachable, an existing offline window can still be used. The session check can shorten or withdraw that window, even while a form is open. The phone keeps the shorter limit with the protected session if the entry file is full. Extending the window requires a successful journal and schedule check and room to save the new permission. If the app asks you to reconnect, free up space and sign back in with the original account to recover pending entries.

During an approved window, verify with your phone’s screen lock to use **Quick check-in** and, for an eligible pregnancy, **Log a movement**. This verification applies even if app lock is off. After a disconnected restart choose **Unlock offline entries**. Offline entry shows pending times and displays urgent warnings as needed. Save before the displayed deadline. Reopening history, upgrading the app, changing devices or resolving a clock discrepancy requires a connection.

An unfinished check-in stays in memory while the app is running. After unlocking or reconnecting to the same device session, use **Resume check-in** or **Continue check-in**. Review any change of timeline before saving. Choose **Discard unsaved check-in** to clear only the form. Ending the session or terminating the app can lose unsaved answers. Save first to keep an entry after a restart.

Safety rules run on the phone before saving. **Saved on this phone** means the encrypted write succeeded. Open the pending count to see times or choose **Sync now** after reconnecting. The app stores up to 100 entries. A failed write leaves the form unsaved. A browser tab keeps an unsent check-in in memory and warns before closing it when the browser permits. Closing the tab or terminating the browser can lose the form.

The iPhone file uses [CryptoKit AES-GCM](https://developer.apple.com/documentation/cryptokit/aes/gcm), complete file protection, a device-only Keychain key and an [excluded directory](https://developer.apple.com/documentation/foundation/urlresourcekey/isexcludedfrombackupkey). Android uses AES-GCM with separate Keystore keys and atomic files under [noBackupFilesDir](https://developer.android.com/identity/data/autobackup). The encrypted file contains pending check-ins and movements, alert status and the minimum information needed to enforce the offline deadline and tracking context. Elapsed device time remains local. No recordings, messages or documents enter this queue.

After verification, migration and reminder reconciliation, entries sync in order with their original time, time zone, event ID, platform and timeline. A missing or inconsistent receipt keeps the local copy. A changed entry or timeline pauses the queue. Compare the pending copy with History before deciding whether to discard it. A retry after a lost reply uses the same ID. Signing out or changing services offers sync, cancellation or explicit discard. Remote removal stops service access immediately. The phone clears protected data on the next verified contact. If the session expires first, reconnect the same account to recover pending entries. A different device cannot recover drafts that never reached the service.

If a save is interrupted repeatedly, automatic retries pause. **Sync now** retries the same entries in order, using the original capture information. Opening an account after disconnection checks the current schedule and history. A correction on another device can update an open record. Your in-progress edits stay separate until you review both versions. A retry of an accepted correction checks the original receipt.

Signing out with pending entries offers **Cancel**, **Sync now** or **Discard and sign out**. The last option removes local pending work after the service confirms the exit. Entries already received by the service stay in History. If the phone cannot finish local cleanup, it closes the private screen. Unlock it and retry cleanup before signing in. Interrupted messages and uploads do not join the offline queue. Check History or Vault before choosing to submit them again.

### Protected storage checks

On a dedicated simulator run `make ios-simulator-entry-test IOS_TEST_SELECTION=-only-testing:HerSpaceDeviceTests/ProtectedDraftTests` with `IOS_SIMULATOR_ID` set. These tests run inside the personal app’s sandbox with separate keys and files. The simulator test targets use a separate `TestBuilds` folder. If a previous test bundle remains in an app, use a fresh `IOS_DERIVED_DATA` path for the personal build. On a dedicated Android emulator run `make android-debug`, followed by `./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=xyz.herspace.app.ProtectedStoreTest` from the Android project. Use a single isolated test target. Tests do not open an identity picker. They do not establish physical device lock, backup or migration behavior.

### Measuring launch and feedback locally

Use a dedicated, unconfigured installation with no personal entries. Keep the build and companion revision fixed and run each target separately. Record the OS, model, launch times, failures and the 19th sorted result from 20 launches. These timings include automation overhead. Record physical devices, actual service wake and voice latency separately.

- Set `IOS_SIMULATOR_ID` to a dedicated iPhone or iPad simulator with no personal records. Run `make ios-simulator-entry-test IOS_TEST_SELECTION=-only-testing:HerSpaceUITests/BundledStartupTests`. This builds the unconfigured app separately from the test runner, installs it and compares all installed files to the build before timing. It refuses to replace a configured copy. Each trial terminates HerSpace, taps its Home Screen icon, checks that the signed-out screen has no Help button, then opens the sign-in explanation. Use the results only if the final installed digest still matches.
- For Android use a dedicated emulator with `ANDROID_SERIAL` set. Install an isolated signed APK with no service origin, plus the matching debug and instrumentation APKs from `./gradlew :app:assembleDebug :app:assembleDebugAndroidTest` in the Android project. Open the signed app. From the repository root run `HERSPACE_LOCAL_REHEARSAL=1 node scripts/check-android-startup.mjs "$APK_PATH"`. This command checks installed bytes and the local bundle, stops only HerSpace before each launch and checks that the sign-in explanation opens without a separate Help button. It rejects physical devices. The report separates the first Android frame from the time until help is accessible. It counts unsuccessful launches and records an interrupted instrumentation run without reporting a passing percentile.
- For a separate Android accessibility check, enable TalkBack on the dedicated test emulator and leave the signed-out screen available. Run `adb -s "$ANDROID_SERIAL" shell am instrument -w -e class 'xyz.herspace.app.BundledStartupTest#screenReaderActionsOpenAndCloseSignInDetails' -e closedRelease true xyz.herspace.app.debug.test/androidx.test.runner.AndroidJUnitRunner` after stopping the test app. Verify that the test opens the urgent guidance, reaches Close and returns to the original help button. It keeps the active screen reader running and checks the focused elements. Test spoken output and gestures separately with a person using the device.
- After `make build`, run `node --import tsx --test --test-concurrency=1 test/safety-browser.mjs test/performance-browser.mjs` with Chrome installed. The browser tests measure visible feedback for offline urgent selections, delayed saves with a year of entries, and queued entries with an isolated test bridge. The storage tests above time encryption, writing and reopening separately. A physical tap through durable confirmation still requires an installed device.

For Android renderer recovery, use a dedicated API 29 or newer emulator, the unconfigured personal bundle and a signed-out debug installation. Build the debug and test APKs with `./gradlew :app:assembleDebug :app:assembleDebugAndroidTest -PrendererChecks` in the Android project. Install both on that emulator. Run the cases in separate processes because disabling WebView lasts for the lifetime of the process.

```sh
adb -s "$ANDROID_SERIAL" shell am instrument -w \
  -e class xyz.herspace.app.InterruptedOpeningTest \
  xyz.herspace.app.debug.test/androidx.test.runner.AndroidJUnitRunner
for unavailable in true false
do
  adb -s "$ANDROID_SERIAL" shell am instrument -w \
    -e class xyz.herspace.app.NativeHelpTest -e noWebView "$unavailable" \
    xyz.herspace.app.debug.test/androidx.test.runner.AndroidJUnitRunner
done
```

The first check interrupts the initial document, checks the retry action, returns from Home and retries. Both renderer cases check the emergency summary, the absence of an extra Help button and the retry action. In the final case the test terminates the running renderer and checks for the sign-in help control after recovery.

## Phone reminders and taps

On a paired device, go to **Today** and tap the bell beside your greeting. It’s labeled **Phone reminders and haptics**. Choose **Allow phone reminders** to request OS notification permission. A notification contains only “HerSpace” and “You have a reminder.” [Local notifications](https://capacitorjs.com/docs/apis/local-notifications) cover the earliest 60 known upcoming items. Opening the app, a schedule change, a clock change or reconnecting replaces outdated requests. Select a different time zone explicitly when travelling. Android uses ordinary inexact scheduling so it can delay delivery. Schedule changes require a connection.

On a configured installation choose **Allow remote updates** separately to receive newly due events through [private notification dispatch](managed.md#private-notification-dispatch). Apple uses the push entitlement and the APNs token returned for this installation. Android uses the Firebase installation ID, with registration and the updates channel activated by opting in. For the Android release, point `HERSPACE_FIREBASE_ANDROID_FILE` at the private path to the matching `google-services.json` client configuration. Keep the server service account out of this file. Restrict the [Firebase client key](https://firebase.google.com/docs/projects/api-keys) to the intended application certificate, package and required APIs. Debug APKs and builds without client configuration leave remote registration unavailable. Test both opt-outs independently. A missing registration, lost connection or muted channel must leave the signed-in updates accessible.

The phone checks the pending requests after changes. The reminder panel shows how far ahead the device has scheduled alerts, the first uncovered time and how many requests remain. The app refills slots on resume and when reminders come due or arrive while the app is active. Apple reports pending notification requests. On Android, HerSpace checks stored requests against existing [broadcast intents](https://developer.android.com/reference/android/app/PendingIntent#FLAG_NO_CREATE). Neither check confirms display. A partial readback offers **Check schedule again** and reports only observed registrations. Urgent guidance supersedes an earlier routine pain follow-up.

If you report a current or possible pregnancy during a check-in, HerSpace pauses cycle estimates and removes period reminders from this phone, including ones already in Notification Center. This also works with a protected offline check-in. Other devices need to reconnect to receive the change. Reporting a pregnancy in the past year alone leaves resumed cycle tracking in place. Urgent guidance still takes priority.

If tracking changed on another device and your phone can’t read the new settings, it hides old estimates and pauses affected alerts. Your unsent answers stay in the open form. Choose **Check tracking again** in the check-in, or **Try again** on the main screen, once you have a connection. If the timeline changed, review where the draft belongs before saving. Urgent help remains available. Homegirl keeps earlier estimates in History when your dates change.

When this phone reconnects, it checks which local reminders still apply. Completing a reminder, snoozing it or cancelling the visit retires its previous alert. A protected device record pairs notification numbers with opaque schedule markers, so the app can remove a particular alert after a restart. Other local alerts and separately tagged remote updates are left in place.

For installed iPhone tests, stop the development listener on port 8096 and set `IOS_SIMULATOR_ID` to a dedicated signed-out simulator. Run `node --import tsx --test test/schedule-installed.mjs`. Each case uses its own temporary account and loopback service. The checks cover 60 registrations before and after eight cancellations and relaunch, automatic refill, selective removal after a check-in, snooze, completion and opt-out. A simulator-only readout reports the number of visible local alerts and whether the first one is still present.

For the installed Android reminder check, use a dedicated, signed-out emulator with notifications allowed, no open permission dialogs and no existing port 8096 reverse mapping. Set `ANDROID_SERIAL` to its emulator serial and `ANDROID_TEST_AVD` to its AVD name. Use `make android-development` and `(cd android && ./gradlew :app:assembleDebugAndroidTest -PdevelopmentClient)`. Install the development app and its test APK on that emulator. Run `node --import tsx --test test/schedule-android-installed.mjs`. The check verifies two OS notifications, snooze, completion, refill, opt-out and sign-out. It cancels one local alarm directly to verify that the app removes the remaining reboot record.

The same panel controls [haptics](https://capacitorjs.com/docs/apis/haptics). Taps are off by default and suppressed with reduced motion. Urgent guidance interrupts routine taps and pauses reminder scheduling. [Preferences](https://capacitorjs.com/docs/apis/preferences) stores the non-sensitive options. Sign-out clears the options and cancels outstanding notifications.

On Android this panel also checks the system notification switch, [notification channels](https://developer.android.com/develop/ui/compose/notifications/channels), [Battery Saver](<https://developer.android.com/reference/android/os/PowerManager#isPowerSaveMode()>) and [background restrictions](<https://developer.android.com/reference/android/app/ActivityManager#isBackgroundRestricted()>). Review the affected setting from the sheet. Returning to HerSpace checks permission and reconciles the schedule. Turning off phone reminders cancels the local schedule even when the channel was already muted. Check Today and your inbox if delivery is delayed.

## Recording

Allow voice processing from Today, Homegirl or Account & privacy before sending a recording. In **Homegirl**, tap to start and stop, or hold and release. At two minutes HerSpace stops for review. Listen, trim, discard or choose **Send recording**. Leaving the app or interrupting capture discards unsent audio. If you decline microphone access, you can type or open urgent help.

If the microphone takes more than 30 seconds to start, HerSpace cancels the attempt and keeps your typed draft. [A browser permission request can remain unanswered](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia). A late response cannot start recording. Tap again when ready.

Apple devices use [AVAudioEngine](https://developer.apple.com/documentation/avfaudio/avaudioengine) and Android uses [AudioRecord](https://developer.android.com/reference/android/media/AudioRecord) for 16 kHz mono input. Android can use the WebView recorder if the device lacks that input format. Captured samples stay in memory until review or discard. Review uses WAV for native capture. The browser negotiates its recording format. Spoken replies require a separate choice on each device. The app checks the decoded signal before it plays an MPEG reply with the system player. Interruptions stop playback. The text remains available.

### Isolated microphone and player checks

Use `node --import tsx --test --test-concurrency=1 test/voice-browser.mjs test/speech-browser.mjs test/voice-limit.mjs` after a personal build. Chrome must provide the isolated test input. The speech tests use FFmpeg and local test speech from `say` on macOS or `espeak-ng` on Linux. These checks use isolated connectors. They cannot establish provider quality or device audio routing.

In a local development build, **Homegirl → Test microphone** lets you review and discard a clip without sending it. This check cannot assess symptoms or verify Deepgram. Use only invented content. The iOS simulator tests for tap, hold and hands-free use a generated silent stream and the WebKit recorder. The separate permission test uses the system prompt and declines access. The audio conversion tests exercise the system converter without opening a microphone.

For the Android checks, use the dedicated development APKs and environment described under [Phone reminders and taps](#phone-reminders-and-taps). Start a fresh, read-only emulator with `-no-audio`, the development microphone permission undecided and port 8096 free. On a Mac with `say` and `ffmpeg`, run `node --import tsx --test test/voice-android-installed.mjs`. Allow more than two minutes for the recording limit. The tests reset the development microphone permission and remove their own generated sentence. A playback clock or a decoded buffer cannot establish audibility. Check spoken input, speaker and headset routes on physical devices separately.

## Device boundary

The native bridge uses the [iOS Keychain](https://developer.apple.com/documentation/security/ksecattraccessiblewhenunlockedthisdeviceonly) or a file in Android's no-backup directory encrypted with a [Keystore](https://developer.android.com/privacy-and-security/keystore) key. The [access contract](access.md#installed-device-sessions) covers pairing, scoped fetch and event streams. Device credentials, pending renewal IDs and recovery handles stay in protected storage. Reopening uses the current account after any required device unlock. The app retains its pairing during network interruptions and scheduled service pauses. It retries while visible with increasing delays up to one minute. Returning to the app or restoring connectivity prompts another check. **Try again** requests a check immediately. An ended term cannot authorize access to saved history or unlock expired offline entries. Once the same service is renewed, the app can rotate its credentials without another sign-in. It never silently replays a write or overrides an explicit sign-out. The debug build can use loopback only when no deployment origin is configured. A release has no loopback fallback. `HERSPACE_MOBILE_ORIGIN` at sync time accepts a fixed HTTPS origin without credentials, paths or query strings. No live enrollment service is configured. Signing, identity verification and pilot activation remain separate release checks.

Only `herspace://app/today`, `herspace://app/friend`, `herspace://app/care` and `herspace://app/vault` are recognized for tab selection. These links carry no credentials or personal content. A protected surface must open first. On Android, Back closes a dialog, returns to Today or backgrounds the app. Both release and debug Android builds set [FLAG_SECURE](https://developer.android.com/security/fraud-prevention/activities). Review the live UI on the device. Android screen captures may appear blank.

## Verifying packages before distribution

Use a clean revision with the same `package.json` version, Android version name and iOS marketing version. Increment the Android version code and iOS project version together. Configure `HERSPACE_MOBILE_ORIGIN` and `HERSPACE_LINK_ORIGIN` with the approved service and separate HTTPS return host. Keep signing material, invitation receipts and the Firebase client configuration in owner-only files outside the checkout. The commands below build and inspect local artifacts. Publishing, uploading and enrollment need separate authorization.

- Android requires `HERSPACE_ANDROID_KEYSTORE`, `HERSPACE_ANDROID_ALIAS`, `HERSPACE_ANDROID_STORE_PASSWORD_FILE`, `HERSPACE_ANDROID_SIGNER_SHA256` and `HERSPACE_FIREBASE_ANDROID_FILE`. Set `HERSPACE_ANDROID_KEY_PASSWORD_FILE` when the key uses a different password. Pin the previously approved certificate independently of the package. Run `make android-apk`. The verifier checks the APK using the SDK tools including [apkanalyzer](https://developer.android.com/tools/apkanalyzer), and validates the signed Android App Bundle with [bundletool](https://developer.android.com/tools/bundletool). The Play upload and the standalone APK stay distinct.
- For Apple distribution, use an installed Apple Distribution identity and set `HERSPACE_IOS_PROFILE` to the App Store profile. Run `make ios-ipa` to archive, export and verify the IPA. Inspect the iPhone and iPad device families, team, signer, push entitlement and verified return links. A simulator build, unsigned archive or Personal Team install provides no TestFlight channel.
- After an approved clean install, exercise the real distribution update on each supported product. Leave a protected entry pending, close the app and upgrade in place. Verify the original owner, episode, timestamp, deliberate zero and pending count, then reconnect and confirm one receipt. Reopen and recheck reminders. Do not uninstall or clear local storage to recover an upgrade.
- On Android, set `ANDROID_SERIAL` to the physical test device and open the exact standalone APK. After testing the TestFlight invitation, provide `HERSPACE_TESTFLIGHT_RECEIPT` as a private JSON file with `appId`, `version`, numeric `build`, `ipaSha256`, `url`, `verifiedAt`, `expiresAt` and `installVerified` set to true. Record actual UTC observations. Leave this variable unset until verified.

Run `make mobile-artifacts`. The package check compares every companion file and the native settings, checks signing continuity, and requests the download over local HTTP. Keep `artifacts/latest/` private. Only its `public/` subdirectory is eligible for an approved read-only mount at `/opt/herspace/artifacts/latest/public/` readable by the access service. Set `HERSPACE_DOWNLOAD_MANIFEST_SHA256` to the independently approved public manifest digest. The access service checks its installed web revision, origins, `HERSPACE_ANDROID_CERTIFICATES` and `HERSPACE_APPLE_APP_PREFIX`. Unavailable channels stay hidden. The download API exposes only supported metadata and verified APK bytes.

For isolated local install checks set `HERSPACE_LOCAL_REHEARSAL=1` for the entire run and use a disposable signing identity. Rehearsal files remain under `artifacts/rehearsal/`. They are ineligible for distribution.

### Build 2 compatibility and recovery

Version 0.1.0 build 2 targets Android API 26+ and iOS/iPadOS 16+. Existing encrypted version 1 queues migrate on the original installation after owner and endpoint checks. A failed read must leave the recoverable record intact. If delivery fails, withdraw the channel by removing its approval and keep the signed artifacts and pending entries private. Pause writes that depend on an incompatible schema. Restore a compatible service and ship a higher build with the original signing identity and a reader for both queue versions. Requalify affected devices before reopening downloads. Never install an older binary over a migrated queue.
