# Verre X for Android

The Android app opens the existing Verre X remote interface in the system WebView.
The desktop host runs the agents and manages pairing.

1. On the host, open **Settings → Remote access** and start a connection.
2. In the Android app, paste the pairing link or enter the host address and then
   enter the one-time code on Verre X's pairing page.
3. Leave **Remember this browser** enabled on direct private LAN HTTP to reconnect
   after restarting the app. The app encrypts the paired session for the selected
   origin using Android Keystore. This option requires the corresponding host web
   build. A remembered WebView session moves into native storage after the host
   accepts it. On HTTPS the WebView keeps the remembered session.

Swipe right from the left edge of the mobile interface to open the conversation
drawer. Android Back dismisses the keyboard or the open overlay first, then
returns through page history. At the root it opens the app menu to reload, change
the host, or close the app. The drawer gesture and overlay handling require a
Verre X host serving the corresponding web build.
See [Remote access](../../docs/remote.md) for host setup.

## Build

With Android SDK 36 and a Gradle-compatible JDK installed, run
`gradlew.bat :app:assembleDebug` from this directory on Windows
(`./gradlew :app:assembleDebug` on Linux or macOS).

The installable debug APK is at `app/build/outputs/apk/debug/app-debug.apk`.

The fork's [Release workflow](../../.github/workflows/release.yml) attaches a
signed APK to each release draft. It uses the existing PKCS#12 signing key in
the `ANDROID_RELEASE_KEYSTORE` (base64) and `ANDROID_RELEASE_PASSWORD` GitHub
Actions secrets. Set the `ANDROID_RELEASE_CERT_SHA256` repository variable to
the original release certificate's lowercase SHA-256 digest. The workflow
checks the certificate before uploading the APK.
