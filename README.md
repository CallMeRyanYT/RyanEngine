# RyanEngine

**RyanEngine** is a clean, beginner-friendly, **100% offline cross-platform chess companion app** built with **Tauri v2 + React + TypeScript + Vite**. It compiles to both a **Windows `.exe`** and an **Android `.apk`**, excels at **5-minute Blitz (5+0)** including **⚡ Low-Time Scrambles (`<45s`)**, supports **zero-touch PC-to-Phone LAN auto-sync** with instant deviation recovery, and keeps its entire chess engine isolated inside `src/engine/` with **zero React, DOM, or Tauri imports** so it can later be dropped unmodified into a standalone Node.js official chess bot.

---

## Android installation

Download the signed APK from [GitHub Releases](https://github.com/CallMeRyanYT/RyanEngine/releases/latest) on your phone. Open the APK to install it. Both Maia-2 models and Stockfish are included for offline play.

In **Settings → Engine → Maia-2 Model**, choose **Normal** (default) or **Rapid**. RyanEngine remembers your choice and warms up the selected model. Choose **Human-Weighted** or **Pure Maia** to use it. **Max Stockfish** bypasses Maia.

## Architecture Overview

- **`src/engine/` (Bot-Ready Core — Zero UI / DOM / Tauri Imports)**
  - **Stage 1 — Human Opening Book (`openingBook.ts` / `openingBook.json`):** 293 `chess.js`-verified opening positions (plies 1–10) with `Solid e4/d4` and `Aggressive Tactical` personas weighted by Elo tier (`<1000`, `1000–1400`, `1400–1700`, `1700–2000+`) for instant `0ms` opening replies. Exits immediately into Stages 2–3 on off-book beginner moves.
  - **Stage 2 — Maia-2 Elo-Conditioned Policy (`maiaPolicy.ts`):** Uses `@indiefoundry/maia2-onnx` abstracted behind `IHumanPolicyModel` (ready for drop-in Maia-3 upgrades), with `chess.js` castling/en-passant FEN sanitation and proper Black-to-move vertical mirroring.
  - **Stage 3 — Stockfish Tactical Guardrail, Sub-1000 Punisher & Human-Weighted Selection (`selector.ts`):**
    - Normal 5+0 Blitz: Maia-2 + Stockfish `movetime 220` ms (`MultiPV 5`) -> ~300ms total.
    - ⚡ Low-Time Scramble (`<45s`): Stockfish `movetime 60` ms (`MultiPV 3`) -> `<120ms`, boosting practical blitz moves (safe checks, clean recaptures, simple trades) while blocking hanging pieces and mate-in-2.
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

1. Initialize the Tauri v2 Android project (first time only):
   ```bash
   npm run tauri android init
   ```
2. **Allow local LAN `ws://` cleartext traffic for PC-to-Phone Wi-Fi Sync:**
   Open `src-tauri/gen/android/app/src/main/AndroidManifest.xml` and ensure `android:usesCleartextTraffic="true"` is set on the `<application>` tag (plus `<uses-permission android:name="android.permission.CAMERA" />` if using the built-in QR scanner):
   ```xml
   <uses-permission android:name="android.permission.INTERNET" />
   <uses-permission android:name="android.permission.CAMERA" />
   <application
       android:usesCleartextTraffic="true"
       ...>
   ```
3. Build split-ABI release APKs:
   ```bash
   npm run tauri android build -- --apk --split-per-abi
   ```

The `.apk` files (e.g., `app-arm64-v8a-release.apk`) will be located under:
- `src-tauri/gen/android/app/build/outputs/apk/universal/release/` or `src-tauri/gen/android/app/build/outputs/apk/<abi>/release/`

---

## 6. Connect the read-only browser extension

Use **? → Connect extension** in the Windows app for the same walkthrough. Only use engine assistance where permitted, such as practice and analysis.

1. In the guide on Windows, click **Open extension folder**. Copy the folder path from File Explorer. Alternatively, extract **RyanEngine-Extension.zip** from [Releases](https://github.com/CallMeRyanYT/RyanEngine/releases/latest) or use `relay/extension` from this repository.
2. In Chrome or Edge, navigate to `chrome://extensions` or `edge://extensions`. Enable **Developer mode**, then **Load unpacked** and select the folder containing `manifest.json`. After updating the extension files, click Reload on its card.
3. In **Settings → PC board sync**, leave **This PC only** selected for local use or pick the adapter shared with Android. Start PC sync. Refresh a single Chess.com analysis or practice board. The status changes from **Waiting for board** to **Synced** after a position arrives.
4. On Android, tap the QR button under **PC board sync** and scan the PC code. Alternatively paste the full link and press **Connect to PC**. Scan again after restarting the host. Only use a trusted private network. The QR contains a temporary access path and board data travels over unencrypted WebSockets.
5. Enable **Auto-preview my reply** on each device that should show the piece moving. The preview shows a legal suggestion after the opponent moves. A different move on the browser replaces it. Only confirmed browser moves enter the history. Each device runs its own models, so settings and search speed can affect suggestions.

### Connection options

- **Wi-Fi or hotspot** — use a shared network that allows communication between clients.
- **USB** — use a data cable, enable USB tethering on the phone and refresh the list of adapters in the Windows app. Choose the new adapter before starting PC sync.
- **Bluetooth** — pair the devices, enable Bluetooth tethering and join the phone’s Personal Area Network on Windows. Select that adapter. These two methods require IP tethering support on both devices. Simple cable charging or Bluetooth pairing alone does not create a network.

If the phone cannot connect, check the chosen adapter and Windows Firewall for port 8765 on the trusted network. If the board is missing, reload the extension and board tab. Start from the initial position when possible, as board diagrams alone may omit the side to move or castling rights. For local testing, serve the included `test-board` directory on localhost.

The optional legacy Node server (`cd relay/server`, then `npm ci` and `npm start`) uses the same port. Stop it before using the integrated host. It does not implement pairing secrets or update checks.

### Check for updates

**Settings → Engine & Sync → Check for updates** compares the installed version with the latest GitHub release. On Windows, install GitHub CLI in its standard Program Files location and sign in with `gh auth login` using an account that can read the repository. A paired Android app can request just the version tag through the Windows app. For a direct check, supply a fine-grained token with read-only Contents access for this repo. The app clears that field on check. Use **GitHub** to open the latest release in a signed-in browser and choose a download. Installation is manual.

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
