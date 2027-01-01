# RyanEngine

RyanEngine is a Windows and Android blitz companion. Both Maia-2 models and Stockfish run locally. Update checks and optional board sync need a connection.

## Install and play

Download the Windows x64 installer or the signed Android APK from [GitHub Releases](https://github.com/CallMeRyanYT/RyanEngine/releases/latest). Sign in to GitHub with access to the private repository. On most Android phones choose **arm64**. Use **universal** for other supported architectures.

- In **Settings → Engine & Sync → Maia-2 Model**, choose **Normal** or **Rapid**. The choice persists. Human-Weighted and Pure Maia use the selected model. Max Stockfish bypasses it.
- Drag a piece or tap a piece and its destination. With Smart One-Tap enabled, a single tap works when only one piece can reach the target. Turn off Auto-Queen for a promotion picker. Low Time uses a queen immediately.
- Choose **Chess.com Classic Green**, **Midnight Slate** or **Tournament Wood** and optionally turn on **Fast Blitz Animations**. Low Time automatically shortens transitions. The main board respects reduced motion.
- **Float** pins a compact window on Windows. The Android overlay requires display-over-other-apps permission and uses a tap board with automatic queen promotion.
- **PC Sync** mirrors a position and hides arrows. Use **New game** to clear the local game while staying paired. A repeated final board is ignored until the next position arrives.
- The separate **Phone Sync** mode includes optional device input. Leave that switch off for app-only previews. Use engine assistance only for permitted practice or analysis.

## UI and engine checks

Run `npx tsc --noEmit`, `npx vitest run`, `npm run gauntlet`, and `cargo test --manifest-path src-tauri/Cargo.toml --lib`. Run `npm run test:board` with Chrome installed to test mouse and touch input, promotion, castling, en passant, repetition, undo, themes and reduced motion. Screenshots go to a temporary directory. `npm run icons` rasterizes `assets/ryanengine-icon.svg`, runs Tauri's icon generator and prepares the Windows layers and Android adaptive resources.

## Architecture Overview

- **`src/engine/` (Bot-Ready Core — Zero UI / DOM / Tauri Imports)**
  - **Stage 1 — Human Opening Book (`openingBook.ts` / `openingBook.json`):** 293 `chess.js`-verified opening positions (plies 1–10) with `Solid e4/d4` and `Aggressive Tactical` personas weighted by Elo tier (`<1000` and `1000+`) for instant `0ms` opening replies. Exits immediately into Stages 2–3 on off-book beginner moves.
  - **Stage 2 — Maia-2 Elo-Conditioned Policy (`maiaPolicy.ts`):** Uses `@indiefoundry/maia2-onnx` abstracted behind `IHumanPolicyModel` (ready for drop-in Maia-3 upgrades), with `chess.js` castling/en-passant FEN sanitation and proper Black-to-move vertical mirroring.
  - **Stage 3 — Stockfish Tactical Guardrail, Sub-1000 Punisher & Human-Weighted Selection (`selector.ts`):**
    - Normal 5+0 Blitz: Maia-2 + Stockfish `movetime 220` ms (`MultiPV 8`) -> ~300ms total.
    - ⚡ Low-Time Scramble (`<45s`): Stockfish `movetime 60` ms (`MultiPV 4`) -> `<120ms`, boosting practical blitz moves (safe checks, clean recaptures, simple trades) while blocking hanging pieces and mate-in-2.
    - Sub-1000 / Free-Material Punisher: selects forced mate (`<= 3`) or hanging piece blunders (`> 250 cp` better than alternatives with `Maia prob >= 0.03`) immediately.
    - Modes: `Human-Weighted Best` (default), `Pure Maia Human`, and `Max Stockfish (Debug)`.
  - **Stage 4 — Cognitive Pacing Model (`timing.ts`):** Log-normal 5+0 think-time model with inverted U-curve game-phase scaling, AR(1) serial correlation (`rho = 0.4`), sharp speedups on forced moves/recaptures/book replies, and Maia Shannon entropy scaling—visualized non-blockingly via the circular **Human Pace Ring**.
- **Dual Pre-Warmed Offline Web Workers (`src/workers/` & `src/services/workerBridge.ts`)**
  - **Maia-2 Worker:** Single-threaded `onnxruntime-web` WASM loading bundled local assets from `public/engines/ort/` and the selected ONNX file in `public/models/`.
  - **Stockfish Worker:** Single-threaded `lite-single` build (`stockfish-19-lite-single.js` + `.wasm`, ~1.7 MB) copied automatically into `public/engines/stockfish/` — requires **zero `SharedArrayBuffer` / COOP headers** on Windows WebView2 or Android System WebView.
- **Zero-Touch PC-to-Phone LAN Relay (`relay/` & `test-board/`)**
  - Strictly read-only: **never** moves the mouse, **never** simulates clicks, **never** injects DOM overlays/arrows/buttons onto host pages, and shows **zero** UI on the PC screen.

---

## 1. Prerequisites

- **Node.js 20+** and **npm 10+**
- **Rust toolchain (`rustup`, `rustc`, `cargo`)** — [rustup.rs](https://rustup.rs/)
- **Windows desktop builds:** Microsoft C++ Build Tools + WebView2 (pre-installed on Windows 10/11)
- **Android APK builds:** Android Studio / Android SDK + NDK + Java 17+, with `ANDROID_HOME` and `NDK_HOME` set, plus Rust Android targets:
  ```bash
  rustup target add aarch64-linux-android armv7-linux-androideabi i686-linux-android x86_64-linux-android
  ```

Install dependencies (this automatically runs `scripts/copy-assets.mjs` to bundle Stockfish `lite-single` and `onnxruntime-web` WASM locally for 100% offline execution):

```bash
npm install
```

---

## 2. Download / Export `maia2_int8_fp16.onnx` (100% Offline Bundle)

Both the Windows `.exe` and Android `.apk` bundle everything inside `public/` offline. For source builds, supply both files locally before building. The weights are excluded from Git.

```text
public/models/maia2_int8_fp16.onnx
public/models/maia2-rapid.fp16.onnx
```

### Option A — Export directly from official Maia-2 weights using `IndieFoundry/maia2-onnx`

```bash
git clone https://github.com/IndieFoundry/maia2-onnx.git
cd maia2-onnx

python -m venv .venv
# Windows PowerShell:
.venv\Scripts\Activate.ps1
# macOS / Linux:
# source .venv/bin/activate

pip install maia2 onnx onnxruntime onnxscript

# Export Blitz (or Rapid) ONNX and create the hybrid int8-fp16 (~27.4 MB) model
python python/export_onnx.py blitz
python -c "import sys; from pathlib import Path; sys.path.insert(0, 'python'); from export_onnx import fp16_storage; fp16_storage(Path('models/maia2-blitz.int8.onnx'), Path('models/maia2-blitz.int8-fp16.onnx'))"
```

Then copy the generated quantized model into RyanEngine:

```powershell
# Windows PowerShell (from the maia2-onnx folder)
Copy-Item .\models\maia2-blitz.int8-fp16.onnx "H:\github work\RyanEngine\public\models\maia2_int8_fp16.onnx"
```

```bash
# macOS / Linux
cp ./models/maia2-blitz.int8-fp16.onnx /path/to/RyanEngine/public/models/maia2_int8_fp16.onnx
```

> **Note:** If you haven't placed `maia2_int8_fp16.onnx` yet, RyanEngine will still launch and play cleanly using Stockfish + a deterministic fallback policy while displaying a subtle notice in **Settings → Offline Worker Status**. Once `public/models/maia2_int8_fp16.onnx` is in place, both `npm run tauri build` (`.exe`) and `npm run tauri android build` (`.apk`) automatically embed it 100% offline.

---

## 3. Local Preview (`tauri dev` & Tests)

Run the full unit test suite (engine isolation check, opening book legality, Sub-1000 punisher, Low-Time scramble, Cognitive Pacing, and Live Sync deviation recovery):

```bash
npm test
```

Launch the desktop Tauri v2 development preview:

```bash
npm run tauri dev
```

*(You can also run a quick browser-only UI preview via `npm run dev` at `http://localhost:1420`.)*

---

## 4. Build Windows `.exe`

```bash
npm run tauri build
```

Output installers and executable are generated under:
- `src-tauri/target/release/ryanengine.exe`
- `src-tauri/target/release/bundle/nsis/RyanEngine_1.2.0_x64-setup.exe`
- `src-tauri/target/release/bundle/msi/RyanEngine_1.2.0_x64_en-US.msi`

---

## 5. Build Android `.apk`

The Android Gradle project is tracked in `src-tauri/gen/android` with its native overlay, manifest, adaptive icons and resource files. Keep these customizations when updating Tauri. After installing the prerequisites and supplying both models, run

```powershell
./scripts/build-android.ps1
```

The script builds universal and arm64 APKs for Android 9+ and a separate universal APK for Android 7–8, verifies their package, version, ABIs and certificate with Android Build Tools 36.0.0, and copies verified builds to `src-tauri/target/release-v<version>/`. All release flavors require the original PKCS12 key (`ryanengine` alias). Set `RYANENGINE_KEYSTORE` or use `~/.android/ryanengine-release.p12`. Provide `RYANENGINE_STORE_PASSWORD` through the build environment or a Windows user-protected PowerShell SecureString in `<keystore>.dpapi`. Never commit either file. Gradle rejects a missing key, a different signing certificate or a stale Tauri version.

Keep the package `com.ryanengine.app` and bump Tauri, Cargo and npm versions together. The code is `major × 1000000 + minor × 1000 + patch`, with minor and patch each below 1000. For example, 1.5.6 is 1005006. Both published v1.5.5 APKs used a different signing certificate. For Android 9+, the release script includes Android v3 proof of rotation from that exact certificate to the persistent RyanEngine key. The public certificate history in `src-tauri/gen/android/ryanengine.lineage` allows installed data migration only. It contains no private keys. Publish the verified outputs from `release-v<version>`, since intermediate Gradle APKs lack the migration proof.

Android 7–8 cannot rotate signing keys. The `android7-8.apk` supports clean installs and updates from the original release key. On those versions, back up any data before removing a v1.5.5 install signed with the old debug certificate. Uninstalling removes local app data.

---

## 6. Connect Aurora Link for read-only PC Sync

Use **? → Connect extension** in the Windows app for the same walkthrough. Only use engine assistance where permitted, such as practice and analysis.

1. In the guide on Windows, click **Open extension folder**. Copy the folder path from File Explorer. Alternatively, extract **RyanEngine-Extension.zip** from [Releases](https://github.com/CallMeRyanYT/RyanEngine/releases/latest) or use `relay/extension` from this repository.
2. In Chrome or Edge, navigate to `chrome://extensions` or `edge://extensions`. Enable **Developer mode**, then **Load unpacked** and select the folder containing `manifest.json`. After updating the extension files, click Reload on its card. The extension appears as **Aurora Link**.
3. In **Settings → PC Sync**, leave **This PC only** selected for local use or pick the adapter shared with Android. Start PC sync. Refresh a single Chess.com analysis or practice board. The status changes from **Waiting for board** to **Synced** after a position arrives.
4. On Android, tap the QR button under **PC Sync** and scan the PC code. Alternatively paste the full link and press **Connect to PC**. Both devices remember the private link. Stop PC sync on Windows to revoke it. Use a trusted private network because board data travels over unencrypted WebSockets.
5. Enable **Auto-preview my reply** on each device that should show the piece moving. The preview shows a legal suggestion after the opponent moves. A different move on the browser replaces it. Only confirmed browser moves enter the history. The phone can use a matching desktop suggestion immediately. Different engine settings trigger local analysis.

The Windows relay listens on `0.0.0.0:8765` from startup, including in the tray. The extension publishes over loopback only. Remote clients need the pairing link and a private LAN address. The phone tries the saved address first and uses UDP broadcast on port 8765 to find the paired PC if the IP changes. Guest networks and client isolation can prevent discovery. Allow TCP and UDP 8765 on the trusted network.

The phone checks liveness every 2.5 seconds and drops a silent socket after four seconds. It retries after 0.5, 1 and then 2 seconds until connected. The header dot is green for recent activity, yellow during reconnection and red when offline. **Reconnect / Resync** asks the extension for a new board and restarts analysis from the latest position. Update the unpacked extension and reload its board tab once to enable immediate refresh. Move history covers legal transitions observed by the PC since the last board reset.

### Connection options

- **Wi-Fi or hotspot** — use a shared network that allows communication between clients.
- **USB** — use a data cable, enable USB tethering on the phone and refresh the list of adapters in the Windows app. Choose the new adapter before starting PC sync.
- **Bluetooth** — pair the devices, enable Bluetooth tethering and join the phone’s Personal Area Network on Windows. Select that adapter. These two methods require IP tethering support on both devices. Simple cable charging or Bluetooth pairing alone does not create a network.

If the phone cannot connect, check the chosen adapter and Windows Firewall for port 8765 on the trusted network. If the board is missing, reload the extension and board tab. Start from the initial position when possible, as board diagrams alone may omit the side to move or castling rights. For local testing, serve the included `test-board` directory on localhost.

The optional legacy Node server (`cd relay/server`, then `npm ci` and `npm start`) uses the same port. Stop it before using the integrated host. It does not implement pairing secrets or update checks.

### Check for updates

**Settings → Engine & Sync → Check for updates** compares the installed version with the latest GitHub release. On Windows, install GitHub CLI in its standard Program Files location and sign in with `gh auth login` using an account that can read the repository. A paired Android app can request just the version tag through the Windows app. For a direct check, supply a fine-grained token with read-only Contents access for this repo. The app clears that field on check. If a newer release is available, press **Download update**. On Windows, the app uses GitHub CLI to download and verify the installer. Press **Show in Downloads** and run the installer to finish. If the CLI fails, use **Download in browser**. Android opens the APK for your device in the browser. Sign in to GitHub there with access to this private repository, then open the downloaded APK. The one-time check token is never passed to the browser. **GitHub** opens the release page for other downloads.

Versions through 1.4.0 require a one-time manual installation of 1.4.1 or later to get the download button.

---

## 7. Reusing `src/engine/` in a Standalone Node.js Official Bot

Because `src/engine/` contains **zero React, DOM, or Tauri imports**, you can copy `src/engine/` directly into a Node.js Lichess BOT API / Chess.com official bot project:

```ts
import * as ort from 'onnxruntime-node';
import {
  RyanEngineController,
  Maia2OnnxPolicyModel,
  StockfishUciController,
  createDefaultEngineConfig,
} from './engine';

const session = await ort.InferenceSession.create('./models/maia2_int8_fp16.onnx');
const policyModel = new Maia2OnnxPolicyModel({ session, Tensor: ort.Tensor });
const uciEngine = new StockfishUciController(myNodeStockfishTransport);

const bot = new RyanEngineController({ policyModel, uciEngine });
await bot.warmup();

const config = createDefaultEngineConfig('1400-1700');
const suggestion = await bot.suggestMove(currentFen, config, { remainingSeconds: 180 });
// Use suggestion.uci and suggestion.timing.targetMs directly in your official bot loop!
```
