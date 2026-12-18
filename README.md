# Vonny — Vonage Video Connector + Gemini Live Interactions + Decisions API v2 + WebMCP

![A light-mode web application interface screenshot titled "**Vonny Meeting Assistant**" displays a two-column video conferencing and collaboration dashboard. At the top left, status badges read "**SLEEPING**," "**ROUTER: AUTO (DECISION 2)**," and "**WebMCP: Active (document.modelContext)**" alongside top-right buttons for "**Copy Meeting Link**" and "**Prompts & Tools Guide**." Beneath the header, a toolbar contains a "**Host**" input field, a red "**Leave Meeting**" button, "**Cam On**," "**Mic On**," "**Share Screen**," a red "**Remove Vonny**" button, "**Wake Now**," a blue active "**Auto**" mode button next to "**Duplex 1**" and "**Live 1**," a "**Wake word: Hey Vonny**" input, and an unchecked "**Robot Voice**" checkbox, followed by green status text reading "**Vonny joined in low-cost SLEEPING mode. Say "Hey Vonny" (+ request) or wave to wake!**" On the left, a "**Meeting Room**" panel with session ID "**_dMMWpkfn5-**" shows a large live webcam feed of a bearded man with short dark hair wearing a gray hoodie in front of storage bins and a sunlit window, labeled "**Host (You)**" in the bottom left corner. Overlaid in the lower-center of the video feed is a picture-in-picture card labeled "**Vonny**" and "**SAY "HEY VONNY" OR WAVE**" containing a dark screen with header text "**VONNY // SLEEPING**," glowing blue sleeping face characters "**( - _ - ) zZ**," and footer text "**SAY "HEY VONNY" OR WAVE**." Beneath the video panel is a box titled "**Live Captions & Activity**" with right-aligned status text "**Rolling Captions ready**" and placeholder text reading "**Live spoken captions will appear here when Vonny wakes up.**" On the right, a "**Shared Meeting Board**" panel features an "**Export Recap (.md)**" button above a closed poll card titled "**Team lunch**" marked "**CLOSED**" with three options: "**1. Pizza — 0 votes**," "**2. Ramen — 1 vote**" highlighted by a blue progress bar, and "**3. Tacos — 0 votes**." Below the poll are an "**Action Item**" dropdown and "**Add a note or task...**" input with a blue "**Add**" button, quick action buttons for "**Snap Board Photo**" and "**Quick Sample Poll**," and a "**NOTES & ACTION ITEMS**" section listing two unchecked items: a "**Task**" reading "**From the mobile phone**" and a detailed research note titled "**Research (Chrome WebAuthn support):**" summarizing Google Chrome's WebAuthn Level 3, passkeys, and 2026 API features.](screenshot.png)

A pure **Node.js + Vanilla JavaScript / HTML / CSS** reference application showing how to embed a real-time, multimodal AI meeting collaborator directly inside a **Vonage Video** call using **`@vonage/video-connector`**, the **Google Live Interactions API** (`gemini-live-1` and `gemini-live-duplex-1`), **Google Gemini Decisions API v2** (`gemini-decision-2`), **`gemini-3.5-flash-lite`**, **`gemini-4-hydrogen`**, **Vonage Video Signaling**, and **Chrome WebMCP**.

> **Zero Docker setup required:** Fork this repository and launch it directly in **GitHub Codespaces** (Node.js 24 on Linux x64) with an interactive `setup.js` script that provisions your Vonage Video application automatically.

---

## Architecture Overview

```text
Browser Participants (OT.js + WebMCP)          Companion Phones (/board.html, subscriber-only)
        │  WebRTC A/V + Signals                                  ▲  Live Signals (board_update)
        ▼                                                        │
  Vonage Routed Video Session  ◄─────────────────────────────────┘
        │  @vonage/video-connector (Linux Node.js, 16kHz in / 24kHz out)
        ▼
  connector.js ──► lib/compositor.js (Active speaker + screenshare JPEG via jpeg-js)
        │      ──► lib/kaomoji.js    (Animated 4:3 YUV420P avatar + 24kHz robot voice DSP)
        │      ──► Server-side Rolling Captions (ordered WS assembly -> throttled caption_state)
        │
        ├── [SLEEPING / POLLING] ─► Gemini Decisions API v2 (gemini-decision-2, 0 output tokens)
        │                           • 3-frame webcam wave detection & wake-word gate
        │                           • Wake-free quick WebMCP actions ($0 Live cost)
        │                           • Dynamic Auto-Router (Duplex 1 vs. Live 1)
        │                           • Accessible turn-by-turn voice + finger-count voting
        │
        ├── [AWAKE: LIVE 1]      ─► Live Interactions API (gemini-live-1, thinking_level: minimal)
        │                           • Turn-based structured assistant (70+ languages)
        │                           • Fast inline WebMCP function calling + 3s pre-roll replay
        │
        ├── [AWAKE: DUPLEX 1]    ─► Live Interactions API (gemini-live-duplex-1, full-duplex peer)
        │                           • Continuous 100ms PCM keepalive + 1 FPS vision
        │                           • Non-blocking Sidecar: gemini-decision-2 (intent & sleep)
        │                             + gemini-3.5-flash-lite (sub-second tool extraction)
        │
        └── [RESEARCHING]        ─► Gemini 4 Hydrogen + Google Search (room listening paused)
                                    • Automatic failover to gemini-3.5-flash-lite / ungrounded

```

---

## What This Demo Showcases

### 1. Headless Multimodal Video + Audio in Pure Node.js

* **`@vonage/video-connector`** joins your routed Vonage Video session as a server-side participant—receiving raw `16 kHz` mixed/per-stream PCM audio and video frames while publishing back a `640×480` (`4:3`) `YUV420P` animated **Kaomoji avatar** (`SLEEPING`, `LISTENING`, `SPEAKING`, `RESEARCHING`, `POLLING`) and `24 kHz` audio (with an optional live **Robot Voice** ring-modulator toggle).
* **Smart Multi-Stream Compositing (`lib/compositor.js`):** Subscribes to all human cameras and screenshares, skips participants whose cameras are off, spotlights any active screenshare or current speaker, and caps tiled cameras to the **4 most recent speakers** before encoding `1 FPS` JPEGs with pure-JS `jpeg-js`.

### 2. Cost-Controlled System 1 / System 2 Architecture

Because `gemini-live-duplex-1` bills per second while connected (even during silence), keeping the Live Interactions WebSocket closed until needed drops idle meeting costs to **$0/min**:

* **System 1 Sleep Gate (`gemini-decision-2`):** While Vonny is asleep `( - _ - ) zZZ`, the server captures a rolling **3-frame `256×192` webcam burst** (sampled every 650 ms, evaluated every 2 s) alongside a **3-second sliding audio buffer** with **0 output tokens**.
* **Single-Breath Wake + Request:** Say *"Hey Vonny, start a two-minute timer"* in one breath. The moment `gemini-decision-2` detects the wake word, Vonny buffers incoming speech during the WebSocket handshake and replays your pre-roll audio in an accelerated catch-up burst so you never have to repeat yourself.
* **Wake-Free Quick Actions:** While Vonny stays asleep, saying *"Save this to the board"*, *"Check off [task]"*, or *"Stop the timer"* (without the wake word) triggers the corresponding WebMCP board action directly over Vonage Signaling without opening a Live session.
* **Smart Auto-Routing (`Auto | Duplex 1 | Live 1`):** In `Auto` mode, `gemini-decision-2` routes structured commands, bare wakes, and non-English speech to **`gemini-live-1`** (`thinking_level: "minimal"` for reliable inline tool calling), and open-ended brainstorming, pitch critique, or screenshare co-working to **`gemini-live-duplex-1`**. You can also switch modes verbally (*"let's brainstorm"* / *"switch to assistant mode"*) or force either model from the toolbar pill.
* **Non-Blocking Duplex 1 Sidecar:** In `gemini-live-duplex-1` mode, the Live session runs purely as a responsive full-duplex conversational peer (`tools: []`), while a parallel **Decision 2 + `gemini-3.5-flash-lite` sidecar** watches finalized user transcripts. Sleep dismissals (*"thanks, that's it"*) are never blocked by tool extraction, and board actions execute in under a second with a lightweight local parser fallback during API demand spikes.
* **Server-Side Rolling Captions & Clean Lifecycle:** Live Interactions `output.transcript.*` deltas are assembled in strict TCP order on the server and throttled into monotonic `caption_state` Signals (`{ seq, rows }`) so overlapping speech never loses opening words. Saying *"Thanks"*, *"That's it for now"*, or staying silent for 20 seconds calls `session.complete()` cleanly; long active calls automatically handle `interaction.requires_reconnection` and stream a continuous 100 ms zero-PCM silence keepalive.

### 3. Paused-Mic Deep Research (`deep_research`)

Ask a complex question that requires live web search or pinning findings to the board. Vonny announces it will look it up, switches to `( [>]_[>] )`, pauses forwarding room speech to Gemini (keeping the WebSocket alive with silence so the team can keep talking freely), runs grounded research with **`gemini-4-hydrogen`** (`thinkingLevel: "LOW"`, with automatic failover to **`gemini-3.5-flash-lite`** and ungrounded mode if Search isn't enabled on your tier), pins a summary sticky note, and reports back when ready.

### 4. Accessible Turn-by-Turn Multimodal Polling

Powered solely by **`gemini-decision-2`**, polls prompt each participant one at a time (~5.5 seconds per voter) while highlighting their video tile. The server isolates only that voter's `subscriber` audio and camera snapshots—accepting **spoken choices, held-up fingers, or a direct click button** with zero crosstalk or double voting.

### 5. Chrome WebMCP, Companion Board (`/board.html`) & Markdown Recap

* **Shared WebMCP Tools (`public/webmcp-tools.js`):** Tool JSON Schemas register immediately on page load with `document.modelContext` (falling back to `navigator.modelContext`) and sync to the server on both Join and Connector Start. In browsers without WebMCP enabled, a dismissible banner explains how to enable it while every tool continues working seamlessly over **Vonage Video Signaling**.
* **Zero-JS Guide Modal:** Clicking **Prompts & Tools Guide** opens a semantic HTML/CSS `<dialog closedby="any">` via `commandfor` / `command="show-modal"`.
* **Take-Home Companion Board:** Scan the session-scoped QR code in the sidebar to open `/board.html?sessionId=...` on a phone as a **subscriber-only** Vonage client. Boards cache locally in `localStorage` so attendees can click **Export Recap (`.md`)** even after the call ends and import the Markdown file into their own AI tools.

---

## Quick Start in GitHub Codespaces (Recommended)

`@vonage/video-connector` requires **Node.js 18+ on Linux x64 or ARM64**. GitHub Codespaces provides a preconfigured Linux Node.js 24 container and public HTTPS URL automatically:

1. **Fork** this repository to your GitHub account.
2. Click **Code → Codespaces → Create codespace on main**.
3. Wait for `npm install` to finish; the terminal automatically runs `node setup.js` and prompts for:
* **Vonage API Key & API Secret** ([Vonage Dashboard](https://dashboard.vonage.com/getting-started-guide))
* **Google Gemini API Key** ([Google AI Studio](https://aistudio.google.com/apikey))
* **Vonage Application Name** (e.g., `Vonny-Meeting-Assistant`)


4. `setup.js` creates a Video-enabled Vonage application, saves `.env` and `private.key` (both git-ignored), and launches `npm start` on port `3000`.
5. Open your forwarded `https://<codespace-name>-3000.app.github.dev` URL in a full browser tab.
6. Enter your name, click **Start / Join Meeting**, then click **Add Vonny (AI Agent)**.

---

## Running Locally (Linux x64 / ARM64 Only)

If you are developing directly on Linux (or WSL2 / Docker):

```bash
git clone [https://github.com/](https://github.com/)<your-org>/<your-repo>.git
cd <your-repo>
npm install
node setup.js
npm start

```

Open `http://localhost:3000` in Chrome. (Camera/mic access works on `localhost` without HTTPS; for remote participants, expose port `3000` over HTTPS.)

---

## Gemini API Tier & Rate Limit Notes

The app runs on both the **Gemini Free Tier** and **Paid Tier 1**, though **Paid Tier 1** is strongly recommended for live demos and extended testing:

| Feature / Model | Free Tier | Paid Tier 1 (e.g., $5 Prepay in AI Studio) |
| --- | --- | --- |
| **`gemini-live-duplex-1`** | 5 sessions / day (RPD), 1 concurrent | 500 sessions / day, 10 concurrent |
| **`gemini-live-1`** | 20 sessions / day (RPD), 5 concurrent | 5,000 sessions / day, 100 concurrent |
| **`gemini-decision-2`** | 50K tokens / min (TPM), 10K RPD | 3M TPM, 150K RPD |
| **Google Search Grounding (`deep_research`)** | Unavailable (falls back to ungrounded) | 5,000 free search requests / month |

Because the Decision 2 sleep gate closes Live sessions after idle silence or sleep phrases, even a $5 Prepay balance covers dozens of development sessions and conference demos.

---

## Enabling Native Chrome WebMCP (Optional Progressive Enhancement)

All tools work in any browser via Vonage Video Signaling. To also register and inspect native **WebMCP** tools (`document.modelContext`) in Chrome:

* **Personal / Local Testing:** Navigate to `chrome://flags/#enable-webmcp-testing`, set it to **Enabled**, and relaunch Chrome. Reload the app and verify the header badge shows **`WebMCP: Active (document.modelContext)`**.
* **Hosted / Conference Codespace (Origin Trial):**
1. Register your Codespace origin (`https://<codespace-name>-3000.app.github.dev`) in the [Chrome Origin Trials Console](https://developer.chrome.com/origintrials/) for **WebMCP**.
2. Add the generated `<meta http-equiv="origin-trial" content="YOUR_TOKEN">` tag inside `<head>` of both `public/index.html` and `public/board.html`.



---

## Things to Try Once Vonny Joins

| Scenario | What to Say or Do | What Happens |
| --- | --- | --- |
| **Hand-Wave Wake** | Give a natural wave toward the camera | 3-frame `gemini-decision-2` burst wakes Vonny |
| **Single-Breath Command** | *"Hey Vonny, start a two-minute brainstorm timer."* | Routes to **Live 1**, replays pre-roll audio, starts synced timer |
| **Full-Duplex Brainstorm + Sidecar** | *"Hey Vonny, let's brainstorm three ideas for our booth—and add a sticky note to order banners."* | Routes to **Duplex 1**, streams ordered Rolling Captions, and pins the note via the Decision 2 + Flash-Lite sidecar |
| **Wake-Free Quick Action** | *(While asleep)* *"Save this to the board."* | `gemini-decision-2` fires `capture_board_photo` via `getImgData()` at `$0` Live cost |
| **Vision + Board Note** | Hold up an object or share a slide: *"Hey Vonny, what is this? Add it as an action item for Alex and snap a photo."* | Sees via `1 FPS` compositor, calls `add_sticky_note` + `capture_board_photo` |
| **Accessible Poll** | *"Hey Vonny, launch a poll for team lunch: Pizza, Ramen, or Tacos."* | Turn-by-turn voting—speak, hold up 1–3 fingers, or click |
| **Paused-Mic Deep Research** | *"Hey Vonny, do some deep research on Chrome WebAuthn support and pin a summary to the board."* | Switches to `( [>]_[>] )`, pauses listening, runs grounded search, pins note, and reports back |
| **Sleep** | *"Thanks, that's it for now."* (or 20 s of silence) | Calls `go_to_sleep` (Live 1) or Sidecar sleep (Duplex 1) → `session.complete()` → `( - _ - ) zZZ` |

---

## Registered WebMCP & Agent Tools

| Tool Name | Execution Path(s) | Purpose |
| --- | --- | --- |
| `add_sticky_note` | Live 1 / Duplex Sidecar / UI / Companion Board | Adds a sticky note or assigned action item to the session board |
| `complete_action_item` | Decisions v2 (asleep) / Live 1 / Duplex Sidecar / UI / Companion Board | Marks an open action item complete by ID or keywords |
| `capture_board_photo` | Decisions v2 (asleep) / Live 1 / Duplex Sidecar / UI | Captures active screenshare or camera via Vonage `getImgData()`, uploads JPEG, pins URL |
| `start_countdown_timer` | Live 1 / Duplex Sidecar / UI | Starts a synced room-wide countdown timer |
| `stop_timer` | Decisions v2 (asleep) / Live 1 / Duplex Sidecar / UI | Clears the running countdown timer |
| `launch_poll` | Live 1 / Duplex Sidecar / UI | Creates a 2–4 option poll and triggers turn-by-turn Decisions v2 voting |
| `deep_research` | Live 1 / Duplex Sidecar | Pauses room listening, runs `gemini-4-hydrogen` (+ Search on Tier 1), pins summary |
| `switch_to_duplex_mode` / `switch_to_assistant` | Live 1 / Duplex Sidecar | Switches dynamically between `gemini-live-1` and `gemini-live-duplex-1` |
| `go_to_sleep` | Live 1 / Duplex Sidecar | Closes the Live session (`session.complete()`) and returns to Decisions v2 sleep mode |

---

## Project Structure

```text
├── .devcontainer/
│   └── devcontainer.json      # Linux Node.js 24 Codespace with auto setup & port 3000 forward
├── .env.example               # Required Vonage & Gemini environment variable template
├── package.json               # @google/genai >= 3.11.0, @vonage/video-connector, jpeg-js, qrcode
├── setup.js                   # Interactive CLI to provision Vonage Video app & write .env
├── server.js                  # Express 5 API: sessions, tokens, QR SVGs, photo uploads, Signals
├── connector.js               # @vonage/video-connector bridge, System 1 gate, Live pump, Sidecar & polling
├── lib/
│   ├── gemini.js              # Decision 2, Live Interactions WS client, Flash-Lite sidecar & Deep Research
│   ├── compositor.js          # Active-speaker & screenshare pure-JS JPEG compositor (jpeg-js)
│   ├── kaomoji.js             # Pure-JS 4:3 YUV420P Kaomoji renderer, robot voice DSP & WAV helper
│   └── board-store.js         # Session-scoped notes, tasks, photo blobs, timers & poll history
└── public/
    ├── index.html             # Meeting room UI, floating 4:3 Vonny PiP, zero-JS <dialog> guide
    ├── app.js                 # OT.js video room, Rolling Captions, getImgData() upload, poll UI
    ├── board.html             # Mobile companion board (QR target)
    ├── board.js               # Subscriber-only Vonage Signal sync + offline localStorage recap
    ├── webmcp-tools.js        # Shared WebMCP tool schemas, registration & Markdown recap export
    └── styles.css             # Responsive light/dark theme (prefers-color-scheme)

```