# HerSpace on iPhone and Android

The Swift and Kotlin projects bundle the React companion as `xyz.herspace.app`. They launch without a website URL. A first installation shows setup with urgent help available locally. A returning phone verifies the saved device session before requesting the owner's records. A failed check gives a retry and keeps urgent help accessible.

## Build a local copy

Use Node 24+, npm and Make. The root lockfile pins Capacitor CLI, core, Android and iOS at 9.2.1 with App and Splash Screen at 9.0.3. System bars use Capacitor core and Android window insets. Install the [supported toolchains](https://capacitorjs.com/docs/updating/9-0) for the target platform.

- Android requires JDK 21, SDK 37 and build tools 37. Set `ANDROID_HOME` and `JAVA_HOME`. The minimum Android API is 26. Use an up-to-date Android System WebView.
- iOS uses Xcode 27 or newer, Swift Package Manager and a minimum deployment target of iOS 16. Local simulator checks also ran on Xcode 26.2. Use the supported toolchain for release testing.

```sh
make setup
make mobile-sync
make mobile-preview
```

Sync builds `www/dist`, updates both native projects, and compares their asset trees with the original bundle, excluding Capacitor's Cordova shims. Keep the preview process running while testing. Its local API is `http://127.0.0.1:8096` with separate fictional records in `data/mobile.db-access/`. Choose a test identity, use fictional details only, and select **Skip for now** to open Today. The service makes no provider calls.

### Android emulator

In a second shell select your dedicated test emulator from `adb devices`. Set `ANDROID_SERIAL` to its serial. The debug network policy permits cleartext to the device loopback only. The reverse mapping connects that address to your computer.

```sh
make android-debug
adb -s "${ANDROID_SERIAL:?}" reverse tcp:8096 tcp:8096
adb -s "$ANDROID_SERIAL" install -r android/app/build/outputs/apk/debug/app-debug.apk
adb -s "$ANDROID_SERIAL" shell am start -n xyz.herspace.app/.MainActivity
```

### iPhone simulator

Use `xcrun simctl list devices available` and set `IOS_SIMULATOR_ID` to a booted test iPhone. The simulator target uses local ad hoc signing for Keychain access. Disabling signing can prevent the simulator from creating the device session.

```sh
make ios-simulator
xcrun simctl install "${IOS_SIMULATOR_ID:?}" ios/DerivedData/Build/Products/Debug-iphonesimulator/App.app
xcrun simctl launch "$IOS_SIMULATOR_ID" xyz.herspace.app
```

On a dedicated signed-out simulator, `make ios-simulator-test` pairs the fictional June account, opens Today, terminates and relaunches the app, checks restoration and signs out. Run with the preview service active.

## Device boundary

The native bridge uses the [iOS Keychain](https://developer.apple.com/documentation/security/ksecattraccessiblewhenunlockedthisdeviceonly) or a file in Android's no-backup directory encrypted with a [Keystore](https://developer.android.com/privacy-and-security/keystore) key. The [access contract](access.md#installed-device-sessions) covers pairing, scoped fetch and event streams. The debug build can use loopback only when no deployment origin is configured. A release has no loopback fallback. `HERSPACE_MOBILE_ORIGIN` at sync time accepts a fixed HTTPS origin without credentials, paths or query strings. No live enrollment service is configured. Signing, identity verification and pilot activation remain separate release checks.

Only `herspace://app/today`, `herspace://app/friend`, `herspace://app/care` and `herspace://app/vault` are recognized for tab selection. These links carry no credentials or personal content. A protected surface must open first. On Android, Back closes a dialog, returns to Today or backgrounds the app. Production builds restrict Android screen capture. Debug builds allow recordings for visual checks with fictional data.
