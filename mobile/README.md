# Zana POS: Mobile apps (Android & iOS)

The same React web app (`../frontend`) wrapped in native mobile shells with [Capacitor](https://capacitorjs.com):
* **Android**: native shell with custom Bluetooth Classic receipt printing (`plugins/zana-bluetooth-printer`).
* **iOS**: native shell supporting AirPrint, camera barcode scanning, and Over-The-Air (OTA) updates.

```
mobile/
  capacitor.config.json          app id, name, and web assets config (../frontend/dist)
  android/                       generated Android Studio project (committed, per Capacitor guidelines)
  ios/                           generated Xcode / Swift Package Manager project
  plugins/zana-bluetooth-printer native Android plugin: paired-printer list, connect, write ESC/POS bytes
```

The web build has no Capacitor dependency. Inside the apps, the web code finds Capacitor plugins through the
`window.Capacitor` object the shell provides (`frontend/src/utils/nativeUpdater.js` and `nativeBluetooth.js`), so
`frontend` still builds and runs as a normal website.

## Requirements

- Node **22+** (the Capacitor 8 CLI requires it)
- JDK **21** (`JAVA_HOME` must point at it; `java` on PATH is not enough if Android Studio is closed)
- Android Studio with Android SDK Platform **36** (it installs Gradle and the build tools)

## Backend settings the app needs

The app runs from the origin `https://localhost`, so every API call is cross-origin. On the backend:

1. Add the app's origin to `ALLOWED_ORIGINS`, e.g. `ALLOWED_ORIGINS=https://your-web-app.com,https://localhost`
2. In `backend/src/app.js`, add `'Idempotency-Key'` to the CORS `allowedHeaders`:
   `allowedHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key']`.
   The frontend sends that header on sales and payments. Same-origin web deployments never notice it is missing,
   but from the app the browser's preflight check rejects the request, so **checkout fails without this change**.
3. The API must be served over **https**. Android blocks plain http from apps.

## Build and run

```bash
cd mobile
npm install

# Build the web app pointing at your API, then copy it into the Android project
#   macOS / Linux:  VITE_API_URL=https://api.your-domain.com npm run prepare:android
#   PowerShell:     $env:VITE_API_URL = "https://api.your-domain.com"; npm run prepare:android
npm run prepare:android

npm run open          # opens Android Studio; press Run on a phone or emulator
```

### Debug APK

From `mobile/android`:

```bash
./gradlew assembleDebug          # macOS / Linux
gradlew.bat assembleDebug        # Windows
```

Installable file:

**`mobile/android/app/build/outputs/apk/debug/app-debug.apk`**

That path is created by Gradle; it is not committed. Run `prepare:android` first if the web assets are stale.
Rebuild with an **https** `VITE_API_URL`. An APK built against `http://localhost:3000` (the default `frontend/.env`)
cannot reach the API on a real phone.

Run `npm run prepare:android` again whenever the web app changes.

## iOS Build & Installation (Without a Mac)

Because Apple requires macOS to compile iOS binaries locally, this repository includes an automated GitHub Actions cloud workflow (`.github/workflows/mobile-ios.yml`) that builds iOS packages on GitHub's Apple Silicon macOS cloud runners.

### 1. Generating the iOS IPA in the Cloud
1. Push your changes to GitHub `master` (or go to GitHub → **Actions** → **Mobile iOS Build** → **Run workflow**).
2. The GitHub macOS runner automatically:
   - Builds the production React frontend.
   - Syncs the iOS project and Swift packages.
   - Compiles the iOS release archive via `xcodebuild`.
   - Packages and uploads **`ZanaPOS-unsigned.ipa`** as a downloadable artifact.
3. Download the zipped artifact from the completed workflow run.

### 2. Sideloading onto iPhone or iPad from Windows (Free, No Paid Apple Account)
Apple requires every app running on an iOS device to be signed with an Apple certificate. You can sign and install it directly from your Windows PC using your free personal Apple ID:

1. Download **Sideloadly** (free Windows app from [sideloadly.io](https://sideloadly.io)) or **AltStore**.
2. Connect your iPhone or iPad to your Windows PC with a USB/Lightning cable.
3. Open Sideloadly and drag `ZanaPOS-unsigned.ipa` into the Sideloadly window.
4. Enter your personal Apple ID email and password (used to fetch Apple's free developer certificate).
5. Click **Start**. Sideloadly will sign the IPA and install the Zana POS app onto your device.
6. On your iPhone/iPad:
   - Go to **Settings → General → VPN & Device Management**.
   - Tap your Apple ID under "Developer App" and tap **Trust**.
7. Open Zana POS from your home screen.

> [!NOTE]
> **Free personal Apple IDs expire after 7 days**, but because Zana POS includes **Over-The-Air (OTA) updates**, any future frontend bug fixes and cashier UI updates download and apply live over the air without needing to reinstall the IPA!

---

## Over-The-Air (OTA) Live Updates

The mobile app includes self-hosted Over-The-Air (OTA) live updating via `@capgo/capacitor-updater`. Once the APK is installed on devices, future web updates (React components, UI, cashier fixes) can be deployed directly over the air without having to reinstall the APK or wait for Google Play reviews.

### Releasing an OTA Update
1. From the repo root, run:
   ```bash
   npm run build:mobile-ota -- 1.0.2 "Release notes description"
   # or from mobile/: npm run build:ota -- 1.0.2 "Release notes description"
   ```
2. This packages `frontend/dist` into `backend/uploads/updates/bundle-1.0.2.zip` and writes `backend/uploads/updates/manifest.json`.
3. Deploy to Render (or publish via super-admin endpoint `POST /api/platform/app-updates/manifest`).
4. Connected mobile apps download the update in the background when online and stage it safely:
   - Cashiers can tap **"Update now"** between sales when prompted, or
   - The update automatically activates on the next app restart.
   - If a bundle fails JavaScript startup, it automatically rolls back to the safe factory version.

## Setting up a printer (what to tell cashiers)

1. Switch the printer on and pair it in **Android Settings → Bluetooth** (PIN is usually `0000` or `1234`).
2. Open Zana POS → **Settings → Receipt & Printer** (or **Printer settings** on the sale-complete screen).
3. Under **Which Bluetooth printer?** choose the printer, pick the paper width (58 or 80 mm), and tap **Print test receipt**.

The choice is saved on that device only. On Android 12+ the app asks for the "Nearby devices" permission the
first time; it does not need location.

## Limits to know about

- **Bluetooth Classic (SPP) printers only.** Printers that only speak Bluetooth Low Energy are not supported.
  Most cheap 58 mm receipt printers are Classic; a printer's manual or Bluetooth name usually tells you.
- The printer must understand **ESC/POS**, which almost all receipt printers do.
- **Browser printing is not available inside the app** (`window.print()` does not open a print dialog in an Android WebView),
  so Bluetooth is the app's only print route. A fresh install starts on Bluetooth.
- Receipts print as text. The shop **logo is not printed** over Bluetooth yet.
- A Bluetooth printer usually accepts **one connection at a time**. If another phone is connected to it, connecting
  from this app fails until that phone disconnects.

## Before publishing to Google Play

- **Change the app id** in `capacitor.config.json` (and rename `android/app/src/main/java/com/zana/pos` and the
  `applicationId` / `namespace` in `android/app/build.gradle`). It is `com.zana.pos` now and can never change after release.
- Replace the default icons and splash screen (`@capacitor/assets` can generate them from one image).
- Create a signing keystore, bump `versionCode` / `versionName` for each release, and build a release bundle.
- Google Play requires a privacy policy and the Data safety form.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| "Could not connect to the printer" | Printer off, out of range, not paired, or already connected to another phone |
| "Permission was denied" | Allow **Nearby devices** for the app in Android Settings → Apps |
| Every screen shows network errors | Backend CORS (see above), missing https, or the app was built without `VITE_API_URL` |
| APK missing after clone | Gradle has not been run; the APK is a local build output, not in git |
| Garbled characters on the receipt | The printer isn't ESC/POS compatible or uses an unusual code page |
| Paper doesn't cut / feeds too much | Set **Paper cutter** and **Blank lines after the receipt** in Printer settings |
| Long receipts drop lines | Printer buffer is small; report it (the send speed is adjustable in the adapter) |
