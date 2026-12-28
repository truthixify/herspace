# HerSpace on iPhone and Android

The Swift and Kotlin projects bundle the React companion as `xyz.herspace.app`. They launch without a website URL. The personal build keeps enrollment closed until the managed service is available. Urgent help remains available locally. A returning phone verifies the saved device session before requesting the owner's records. A failed check gives a retry and keeps urgent help accessible.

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

### iPhone simulator

Use `xcrun simctl list devices available` and set `IOS_SIMULATOR_ID` to a booted test iPhone. The simulator target uses local ad hoc signing for Keychain access. Disabling signing can prevent the simulator from creating the device session.

```sh
make ios-simulator-development
xcrun simctl install "${IOS_SIMULATOR_ID:?}" ios/DerivedData/Build/Products/Debug-iphonesimulator/App.app
xcrun simctl launch "$IOS_SIMULATOR_ID" xyz.herspace.app.development
```

For the personal client run `make ios-simulator` and select `Release-iphonesimulator/App.app`. The simulator build does not qualify as a signed iPhone or iPad distribution build.

Use `make ios-simulator-entry-test` without service origins to check the closed installation. For an approved live check, use a dedicated signed-out iPhone or iPad simulator with Safari as its default browser. Set the release service and return origins, `IOS_SIMULATOR_ID` and `IOS_DERIVED_DATA`, then run `make ios-simulator-signin-test`. This test opens a real sign-in request and checks the visible email form. It does not submit account information. Separately verify the owner’s return to the installed app, provisioning and relaunch.

On a dedicated signed-out simulator, `make ios-simulator-test` pairs the fictional June account, opens Today, terminates and relaunches the app, checks restoration and signs out. Run with the preview service active.

## Saving a private copy on Apple devices

Choose **Download original** on a report, **Download one-page PDF** on a current visit brief, or **Export my history** in account controls. Choose a private location in [Files](<https://developer.apple.com/documentation/uikit/uidocumentpickerviewcontroller/init(forexporting:ascopy:)>). A folder may sync to other devices. The saved copy is outside HerSpace. Manage and remove it in Files. A history download uses its single-use request even if you cancel the picker. Verify again to request another copy.

The Apple app checks the session and writes bounded chunks to a temporary, backup-excluded folder with complete file protection. It checks the final length and digest before opening the system picker. The picker uses a generic name. The app clears temporary bytes after a choice, cancellation or background interruption and checks for leftovers at launch. An interrupted save cannot confirm a destination. Check the chosen folder before retrying.

On a dedicated simulator with no service origins, run `make ios-simulator-entry-test IOS_TEST_SELECTION="-only-testing:HerSpaceUITests/PersonalEntryTests -only-testing:HerSpaceDeviceTests"` for the signed-out screens, accessibility audit on iOS 17+, protected drafts and transfer checks. Repeat with larger Dynamic Type settings. Verify the final file and user cancellation separately on a physical device.

## App lock and private entries

Open **Account & privacy → App lock** to enable [iOS authentication](https://developer.apple.com/documentation/localauthentication/logging-a-user-into-your-app-with-face-id-or-touch-id) or [Android authentication](https://developer.android.com/identity/sign-in/biometric-auth). The default is off. Choose immediate, one minute or five minutes after leaving. A cold launch always locks when enabled. Use the phone’s enrolled biometrics or its screen lock. Cancelling leaves the lock screen and urgent help available. The app covers the switcher in either theme even with app lock off.

Open **Account & privacy → App lock → Offline entries** to check whether a disconnected save is allowed and when access ends. The service must explicitly authorize a time window after a successful session check. Without that approval, reconnect before saving. A connected check-in can stay open while you retry.

During an approved window, verify with your phone’s screen lock to use **Quick check-in** and, for an eligible pregnancy, **Log a movement**. This verification applies even if app lock is off. After a disconnected restart choose **Unlock offline entries**. Only the entry form, pending times and urgent help are available. Save before the displayed deadline. Reopening history, upgrading the app, changing devices or resolving a clock discrepancy requires a connection.

Safety rules run on the phone before saving. **Saved on this phone** means the encrypted write succeeded. Open the pending count to see times or choose **Sync now** after reconnecting. The app stores up to 100 entries. A failed write leaves the form unsaved. A browser tab keeps an unsent check-in in memory and warns before closing it when the browser permits. Closing the tab or terminating the browser can lose the form.

The iPhone file uses [CryptoKit AES-GCM](https://developer.apple.com/documentation/cryptokit/aes/gcm), complete file protection, a device-only Keychain key and an [excluded directory](https://developer.apple.com/documentation/foundation/urlresourcekey/isexcludedfrombackupkey). Android uses AES-GCM with separate Keystore keys and atomic files under [noBackupFilesDir](https://developer.android.com/identity/data/autobackup). The encrypted file contains pending check-ins and movements, alert status and the minimum information needed to enforce the offline deadline and tracking context. Elapsed device time remains local. No recordings, messages or documents enter this queue.

After verification, migration and reminder reconciliation, entries sync in order with their original time, time zone, event ID, platform and timeline. A missing or inconsistent receipt keeps the local copy. A changed entry or timeline pauses the queue. Compare the pending copy with History before deciding whether to discard it. A retry after a lost reply uses the same ID. Signing out or changing services offers sync, cancellation or explicit discard. Remote removal stops service access immediately. The phone clears protected data on the next verified contact. If the session expires first, reconnect the same account to recover pending entries. A different device cannot recover drafts that never reached the service.

If a save is interrupted repeatedly, automatic retries pause. **Sync now** retries the same entries in order, using the original capture information. Opening an account after disconnection checks the current schedule and history. A correction on another device can update an open record. Your in-progress edits stay separate until you review both versions. A retry of an accepted correction checks the original receipt.

Signing out with pending entries offers **Cancel**, **Sync now** or **Discard and sign out**. The last option removes local pending work after the service confirms the exit. Entries already received by the service stay in History. If the phone cannot finish local cleanup, it closes the private screen. Unlock it and retry cleanup before signing in. Interrupted messages and uploads do not join the offline queue. Check History or Vault before choosing to submit them again.

### Protected storage checks

On a dedicated simulator run `make ios-simulator-entry-test IOS_TEST_SELECTION=-only-testing:HerSpaceDeviceTests/ProtectedDraftTests` with `IOS_SIMULATOR_ID` set. These tests run inside the personal app’s sandbox with separate keys and files. The simulator test targets use a separate `TestBuilds` folder. If a previous test bundle remains in an app, use a fresh `IOS_DERIVED_DATA` path for the personal build. On a dedicated Android emulator run `make android-debug`, followed by `./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=xyz.herspace.app.ProtectedStoreTest` from the Android project. Use a single isolated test target. Tests do not open an identity picker. They do not establish physical device lock, backup or migration behavior.

## Phone reminders and taps

Open the bell on a paired device. Choose **Allow phone reminders** to request OS notification permission. A notification contains only “HerSpace” and “You have a reminder.” [Local notifications](https://capacitorjs.com/docs/apis/local-notifications) cover the earliest 60 known upcoming items. Opening the app, a schedule change, a clock change or reconnecting replaces outdated requests. Select a different time zone explicitly when travelling. Android uses ordinary inexact scheduling so it can delay delivery. Schedule changes require a connection.

On a configured installation choose **Allow remote updates** separately to receive newly due events through [private notification dispatch](managed.md#private-notification-dispatch). Apple uses the push entitlement and the APNs token returned for this installation. Android uses the Firebase installation ID, with registration and the updates channel activated by opting in. For the Android release, point `HERSPACE_FIREBASE_ANDROID_FILE` at the private path to the matching `google-services.json` client configuration. Keep the server service account out of this file. Restrict the [Firebase client key](https://firebase.google.com/docs/projects/api-keys) to the intended application certificate, package and required APIs. Debug APKs and builds without client configuration leave remote registration unavailable. Test both opt-outs independently. A missing registration, lost connection or muted channel must leave the signed-in updates accessible.

The phone checks the pending requests after changes. The bell shows the checked horizon, the first uncovered time when limited, and how many requests remain. The app refills slots on resume and at the next due time while active. Apple reports pending notification requests. Android’s plugin reports its stored requests. Neither confirms display. A partial readback offers **Check schedule again** and reports only observed registrations. Urgent guidance supersedes an earlier routine pain follow-up.

For the installed iPhone capacity test, stop the development listener on port 8096 and set `IOS_SIMULATOR_ID` to a dedicated signed-out simulator. Run `node --import tsx --test test/schedule-installed.mjs`. The test starts a separate loopback service, seeds only its own temporary account, checks the earliest 60 registrations before and after eight cancellations and relaunch, then checks that opt-out clears pending requests.

The bell also controls [haptics](https://capacitorjs.com/docs/apis/haptics). Taps are off by default and suppressed with reduced motion. Urgent guidance interrupts routine taps and pauses reminder scheduling. [Preferences](https://capacitorjs.com/docs/apis/preferences) stores the non-sensitive options. Sign-out clears the options and cancels outstanding notifications.

## Recording

On the local phone preview, select **Friend → Test microphone**. Use a test sound only. Tap to record and stop, or hold and release. Review using the audio player and discard the clip. The check never uploads a recording and cannot assess symptoms. Sending to Deepgram requires separately verified provider terms and consent. Leave the app or interrupt recording to discard it. The text field and urgent help remain available after denial. The simulator UI test uses generated silence as the microphone input and the platform media recorder to produce MP4 audio. Physical audio routes, notification timing and vibration still require device verification.

## Device boundary

The native bridge uses the [iOS Keychain](https://developer.apple.com/documentation/security/ksecattraccessiblewhenunlockedthisdeviceonly) or a file in Android's no-backup directory encrypted with a [Keystore](https://developer.android.com/privacy-and-security/keystore) key. The [access contract](access.md#installed-device-sessions) covers pairing, scoped fetch and event streams. The debug build can use loopback only when no deployment origin is configured. A release has no loopback fallback. `HERSPACE_MOBILE_ORIGIN` at sync time accepts a fixed HTTPS origin without credentials, paths or query strings. No live enrollment service is configured. Signing, identity verification and pilot activation remain separate release checks.

Only `herspace://app/today`, `herspace://app/friend`, `herspace://app/care` and `herspace://app/vault` are recognized for tab selection. These links carry no credentials or personal content. A protected surface must open first. On Android, Back closes a dialog, returns to Today or backgrounds the app. Both release and debug Android builds set [FLAG_SECURE](https://developer.android.com/security/fraud-prevention/activities). Review the live UI on the device. Android screen captures may appear blank.
