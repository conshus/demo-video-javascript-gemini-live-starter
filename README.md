# Vonny — Vonage Video Connector + Gemini Live + Decisions API + WebMCP

A pure **Node.js + Vanilla JavaScript** reference application showing how to join a real-time multimodal AI meeting assistant directly into a Vonage Video session using **`@vonage/video-connector`**, **Google Gemini 4 Live**, **Google Gemini Decisions API (`gemini-decision-1`)**, **Vonage Video Signaling**, and **Chrome WebMCP**.

![A light-mode web application interface screenshot titled "Vonny Meeting Assistant" displays a two-column video conferencing and collaboration dashboard beneath a pale yellow top banner reading "WebMCP Notice: Your browser doesn't expose document.modelContext yet. Vonny's tools still run via Vonage Signaling—to inspect native WebMCP tools, enable chrome://flags/#enable-webmcp-testing or register this Codespace URL for the Chrome WebMCP Origin Trial (see README)." Below the banner, the header shows status badges for "SLEEPING" and "WebMCP: Active (document.modelContext)" alongside buttons for "Copy Meeting Link" and "Prompts & Tools Guide," followed by a toolbar containing a "Host" input field, a red "Leave Meeting" button, "Cam On," "Mic On," "Share Screen," a red "Remove Vonny" button, "Wake Now," a "Wake word: Hey Vonny" input, an unchecked "Robot Voice" checkbox, and green status text reading "Vonny joined in low-cost SLEEPING mode. Say "Hey Vonny" or wave to wake!" On the left, a "Meeting Room" panel with a session ID shows a large live webcam feed of a bearded man with short dark hair wearing a gray hoodie in front of storage bins and a window, labeled "Host (You)" in the bottom left corner. Overlaid in the lower-center of the video feed is a picture-in-picture card labeled "Vonny (Video Connector)" and "SAY "HEY VONNY" OR WAVE" containing a dark screen with glowing blue sleeping face text "( - _ - ) zZZ." Beneath the video panel is an empty box titled "Live Activity & Transcript." On the right, a "Shared Meeting Board" panel features an "Export Recap (.md)" button, a "Timer" reading "00:00" with a red "Stop" button, an "Action Item" dropdown and "Add a note or task..." input with a blue "Add" button, quick action buttons for "Snap Board Photo" and "Quick Sample Poll," empty sections for "NOTES & ACTION ITEMS" and "CAPTURED SNAPSHOTS," and a "Companion Board" card displaying a QR code alongside text reading "Scan to follow notes, photos, and export the Markdown recap on your phone." and a blue link "Open Companion Board."](screenshot.png)

## What This Demo Showcases

- **True Multimodal Video + Audio in Node.js:** `@vonage/video-connector` joins the routed Vonage Video session as a headless Linux participant, subscribing to all human cameras and screenshares (spotlighting the active speaker or screenshare, skipping off cameras, and capping at the 4 most recent speakers) while streaming back an animated pure-JS Kaomoji avatar (`YUV420P`) and 24 kHz audio (with an optional robot voice filter).
- **Cost-Controlled System 1 / System 2 Architecture:**
  - **Asleep (`( - _ - ) zZZ`):** Gemini Live stays closed. Every ~2.5s, **Gemini Decisions API (`gemini-decision-2`)** evaluates low-res video + short WAV audio with **zero output tokens** to detect your customizable wake word (*"Hey Vonny"*), a hand wave, or instant quick-actions (*"save this to the board"*, *"check off [task]"*, *"stop timer"*).
  - **Awake (`( o _ o )` / `( ^ o ^ )`):** Opens **Gemini 4 Live** (`16 kHz` PCM in, `1 FPS` composited JPEG vision in, `24 kHz` PCM out) with instant barge-in (`clearMediaBuffers()`), dismiss phrases (*"thanks"*, *"that's it for now"*), and a 20-second silence auto-sleep.
- **Paused-Mic Deep Research (`deep_research`):** Ask a heavy question and Vonny announces it's looking it up, switches to `( [>]_[>] )`, pauses listening to the room so the team can keep talking, runs grounded research with Gemini, and speaks + pins the findings when ready.
- **Accessible Turn-by-Turn Multimodal Polling:** Powered solely by **Gemini Decisions API**—prompts participants one at a time so there's no crosstalk or double voting, counting spoken choices, held-up fingers, or direct button clicks.
- **Session-Scoped Companion Board (`/board.html`) & WebMCP:** Scan the in-call QR code to follow notes, `getImgData()` board photos, timers, and polls live via a subscriber-only Vonage Signal connection, register shared WebMCP tools, and download a take-home **Markdown Recap (`.md`)**.

## Quick Start in GitHub Codespaces (Recommended)

`@vonage/video-connector` requires Node.js 18+ on Linux x64 or ARM64. Running this repo in **GitHub Codespaces** gives you the exact Linux environment and HTTPS URL with zero Docker setup:

1. **Fork** this repository to your GitHub account.
2. Click **Code → Codespaces → Create codespace on main**.
3. When the terminal opens, `setup.js` prompts for:
   - Your **Vonage API Key** & **API Secret** ([Vonage Dashboard](https://dashboard.vonage.com/settings))
   - Your **Google Gemini API Key** ([Google AI Studio](https://aistudio.google.com/apikey))
   - A name for your new Vonage Video Application
4. `setup.js` provisions the Vonage application, writes `.env` + `private.key`, and starts the server automatically on port `3000`.
5. Open the forwarded `https://<your-codespace>-3000.app.github.dev` preview URL in a full browser tab, click **Start / Join Meeting**, then click **Add Vonny (AI Agent)**.

## Enabling Native Chrome WebMCP (Optional Progressive Enhancement)

All meeting board tools work out of the box in **any browser** over Vonage Video Signaling. To also expose and inspect the native **WebMCP** tools (`document.modelContext`) in Chrome:

- **Local / Personal Testing:** Open `chrome://flags/#enable-webmcp-testing`, set it to **Enabled**, and relaunch Chrome.
- **Hosted / Conference Codespace (Origin Trial):** Register your Codespace origin (`https://<codespace-name>-3000.app.github.dev`) in the [Chrome Origin Trials Console](https://developer.chrome.com/origintrials/) for [**WebMCP**](https://developer.chrome.com/origintrials/#/view_trial/4163014905550602241) and add the resulting `<meta http-equiv="origin-trial" content="YOUR_TOKEN">` tag inside `<head>` of `public/index.html` and `public/board.html`.

## Architecture Overview

```text
Browser Participants (OT.js + WebMCP)     Companion Phones (/board.html, subscriber-only)
        │  WebRTC A/V + Signals                         ▲  Live Signals (board_update)
        ▼                                               │
  Vonage Routed Video Session  ◄────────────────────────┘
        │  @vonage/video-connector (Linux Node.js)
        ▼
  connector.js ──► compositor.js (Active speaker + screenshare JPEG)
        │      ──► kaomoji.js    (Animated YUV420P avatar + 24kHz robot DSP)
        │
        ├── [SLEEPING / POLLING] ─► Gemini Decisions API (gemini-decision-1, 0 output tokens)
        ├── [AWAKE]              ─► Gemini 4 Live (16kHz in / 24kHz out + 1 FPS vision + tools)
        └── [RESEARCHING]        ─► Gemini 4 Hydrogen + Google Search (room mic paused)