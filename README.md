<div align="center">

<img src="https://github.com/user-attachments/assets/54f85b6b-86e9-43f2-8baa-2ce64418b7d4" alt="ShardTune Banner" width="500">

# ShardTune

**Spotify playback and queue controls for your browser.**

Control playback, manage your queue, and find music without leaving your tab.

![Manifest V3](https://img.shields.io/badge/Manifest-V3-1db954?style=flat-square)
![Vanilla JS](https://img.shields.io/badge/Stack-Vanilla%20JS-f7df1e?style=flat-square)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-26262b?style=flat-square)
![Chrome](https://img.shields.io/badge/Chrome-supported-4285f4?style=flat-square)
![Brave](https://img.shields.io/badge/Brave-supported-fb542b?style=flat-square)

</div>

---

## Why ShardTune?

ShardTune is a lightweight browser popup for Spotify playback and device switching. It uses the official Spotify Web API, with no build step or ShardTune account.

## Features

- **Playback**: now playing, progress, play/pause, skip, repeat, shuffle, and volume when the device supports it.
- **Queue and search**: inspect the queue, search tracks or artists, add tracks to the queue, and save tracks to your library.
- **Playlists**: browse available playlist items or play a playlist in context. Accessible playlists you follow can be browsed even if you do not own them. Some playlists, including Spotify editorial playlists, may not expose their items through the API.
- **Devices**: switch playback between available Spotify Connect devices.
- **Sleep timer**: pause playback after a preset or custom interval.
- **Themes**: Default, Editorial Light, Editorial Dark, Terminal, Signal Deck, Record Sleeve, and Night Drive. Change them in Settings → Appearance. The selection is saved locally.

### Keyboard Shortcuts

| Action | Shortcut |
|--------|----------|
| Play / Pause | `Alt + Shift + P` |
| Next Track | `Alt + Shift + Right` |
| Previous Track | `Alt + Shift + Left` |

Customize these at `chrome://extensions/shortcuts`.

---

## Getting Started

ShardTune uses your own Spotify app Client ID and connects directly to Spotify. A Client ID is not a Client Secret; never paste a Client Secret into the extension.

> [Spotify Personal access](https://developer.spotify.com/personal/documentation/web-api/concepts/access-tiers) has eligibility and account limits. Playback control requires Spotify Premium for the account using it. Premium does not grant broader distribution access.

### 1. Create a Spotify App

1. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard)
2. Click **Create App**
3. Name it whatever you want (e.g., `ShardTune`)
4. Add this **Redirect URI**:
   ```
   http://127.0.0.1:43827/spotify/callback
   ```
5. Save and copy your **Client ID**

Register the URI above in the settings for the app whose Client ID you paste into ShardTune. Keep the host as `127.0.0.1` (not `localhost`) and the path exactly `/spotify/callback`, without a trailing slash. ShardTune watches for the callback in the consent tab and closes it; you do not need to run a local web server. For an invalid redirect error, check the app and its saved URI first. See [Spotify’s redirect URI requirements](https://developer.spotify.com/personal/documentation/web-api/concepts/redirect_uri).

### 2. Install the Extension

```bash
git clone https://github.com/hett-patell/ShardTune.git
```

1. Open `chrome://extensions` (or `brave://extensions`)
2. Enable **Developer mode** (top right)
3. Click **Load unpacked** and select the `ShardTune` folder
4. Pin the extension to your toolbar

### 3. Connect Spotify

1. Click the ShardTune icon in your toolbar
2. Paste your **Client ID** and hit **Save**
3. Click **Connect Spotify** and authorize
4. You're in

---

## How It Works

```
popup  <──messages──>  MV3 service worker  <──Web API──>  Spotify
                                |
                       chrome.storage.local
```

- **Sign-in**: OAuth 2.0 Authorization Code with PKCE and a loopback redirect. Credentials are stored by the extension on this browser profile.
- **Spotify Personal**: the player and playlist item reads request both tracks and episodes. Standalone playback commands accept tracks; standalone episodes link to Spotify. See the [December 2026 Web API changelog](https://developer.spotify.com/personal/documentation/web-api/references/changes/december-2026).
- **Dashboard**: select **Open dashboard** in the popup header to open the full-page player, queue, and devices. The popup and dashboard share playback requests while visible. The **Friend Status** panel links to Spotify’s instructions for viewing Listening Activity; the Personal API does not expose friends’ live playback.
- **Playback refresh**: visible controller windows follow playback. Keyboard shortcuts and the sleep timer can still act with no controller window open.
- **Privacy**: the extension sends authorization and playback requests to Spotify, and may check GitHub for updates. There is no ShardTune telemetry backend. The retired Friend Activity and derived listening analytics no longer run; updating does not automatically erase previously saved local data.

## Development checks

Run the full offline regression suite with **Node.js 24+**. The worker tests use `node:module.registerHooks` to reload the extension like a newly started service worker; `bun test` is not a substitute for this check.

```bash
node --test
```

Tests use simulated Spotify responses, not a live Spotify account. For the offline unpacked MV3 smoke test, install full Chromium or Chrome for Testing (not the headless-shell binary), then run:

```bash
python -m pip install playwright
CHROMIUM=/path/to/full-chromium python tests/extension_smoke.py
```

For a no-browser fallback, `tests/popup_dom.py` documents the temporary jsdom setup. That suite verifies popup behavior with simulated extension messages, not Chromium rendering.

Before calling a build ready to release, smoke-test it with your own eligible Spotify Personal app: complete sign-in, switch or select a device, test play/pause, open the queue, search for a track, and open an accessible followed playlist. Close the popup and verify that the browser shortcut and sleep timer still work. Reconnect only if Spotify reports an expired grant or missing permission.

## Tech Stack

| | |
|---|---|
| **Runtime** | Chromium Manifest V3 |
| **Language** | Vanilla JavaScript (ES modules) |
| **API** | Spotify Web API |
| **Dependencies** | Zero |
| **Build step** | None |
| **Storage** | chrome.storage.local |

---

## Browser Support

Requires a Chromium-based browser with [Chrome 116-era](https://developer.chrome.com/blog/chrome-116-beta) extension and web APIs or later. Use a current version of Chrome, Brave, or Edge.

---

## Disclaimer

- Not affiliated with, endorsed by, or sponsored by Spotify.
- Playback control requires Spotify Premium (Spotify API restriction).

---

## Links

| | |
|---|---|
| Developer | [Het Patel](https://github.com/hett-patell) |
| Website | [networkshard.com](https://networkshard.com) |
| Repository | [hett-patell/ShardTune](https://github.com/hett-patell/ShardTune) |

## The Shard ecosystem

| Repo | What it does |
|---|---|
| [ShardLure](https://github.com/hett-patell/ShardLure) | SSH honeypot + threat-intel dashboard |
| [ShardC2](https://github.com/hett-patell/ShardC2) | Red-team C2 framework in Go |
| [ShardFlow](https://github.com/hett-patell/ShardFlow) | Layer-2 LAN workbench (ARP, drop, throttle) |
| [ShardShell](https://github.com/hett-patell/ShardShell) | PHP post-exploitation shell |
| [ShardPass](https://github.com/hett-patell/ShardPass) | Minimal TOTP authenticator (Chrome MV3) |
| [ShardPet](https://github.com/hett-patell/ShardPet) | Pixel-Pokémon browser extension |
| [ShardTune](https://github.com/hett-patell/ShardTune) | Spotify controller (Chrome/Brave) |

---

<div align="center">

**ShardTune** — your music, your data, your browser.

</div>
