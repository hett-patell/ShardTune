<div align="center">

<img src="https://github.com/user-attachments/assets/54f85b6b-86e9-43f2-8baa-2ce64418b7d4" alt="ShardTune Banner" width="500">

# ShardTune

**Spotify controller + listening analytics for your browser.**

Control playback, manage your queue, search tracks, track listening habits — without ever leaving your tab.

![Manifest V3](https://img.shields.io/badge/Manifest-V3-1db954?style=flat-square)
![Vanilla JS](https://img.shields.io/badge/Stack-Vanilla%20JS-f7df1e?style=flat-square)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-26262b?style=flat-square)
![Chrome](https://img.shields.io/badge/Chrome-supported-4285f4?style=flat-square)
![Brave](https://img.shields.io/badge/Brave-supported-fb542b?style=flat-square)

</div>

---

## Why ShardTune?

ShardTune brings playback control, queue management, search, playlists, and a listening analytics dashboard into your browser with zero external dependencies.

No frameworks. No build step. No servers collecting your data. Just vanilla JS talking directly to the Spotify Web API.

Works on **Chrome, Brave, Edge**, and any Chromium-based browser.

---

## Features

### Playback Control

Full player controls right from the popup — no need to tab over to Spotify.

- **Now Playing** — album art, live progress bar, waveform visualization
- **Transport Controls** — play/pause, next/prev, shuffle, repeat (with visual repeat-one indicator)
- **Volume Control** — with graceful handling for devices that don't support it
- **Queue Management** — view and play upcoming tracks, auto-refreshes on track change
- **Search** — find and play tracks or artists directly from the popup. Best Match appears only when Spotify returns one.
- **Podcasts** — switch Search to Podcasts to find shows and episodes, see Spotify’s optional Best Match, and open results in Spotify.
- **Add to Queue** — queue a track from Music search with one click
- **Like/Save** — save tracks to your library instantly
- **Playlists** — choose one from your library or paste an `open.spotify.com/playlist/…` link or `spotify:playlist:…` URI. Browse tracks and episodes up to 20 items at a time, or continue in Spotify. [Spotify Personal](https://developer.spotify.com/personal/documentation/web-api/references/changes/december-2026) allows reading accessible user-owned playlists without owning or collaborating on them. Private or Spotify editorial playlists can still be unavailable. Tracks play at their selected position in the playlist; episodes link to Spotify. Browsing never starts playback.
- **Device Switching** — move playback between Spotify Connect devices
- **Artist releases** — select **Browse** beside an artist in Search to preview up to two pages of their albums, singles, appearances and compilations. Open any release or the full artist discography on Spotify. Clicking the artist name still plays the artist.
- **Copy Track Link** — one-click copy to clipboard
- **Sleep Timer** — 15/30/45/60 min presets or custom duration (up to 8 hours), with live countdown badge
- **Session Stats** — minutes listened, skips, unique artists, day streak

### Appearance

Choose from seven themes in Settings: Default, Editorial Light, Editorial Dark, Terminal, Signal Deck, Record Sleeve, and Night Drive. Your choice applies to both the popup and the dashboard.

### Analytics Dashboard

A full-page dashboard that breaks down your listening habits. All data is computed locally.

- **Session Waveform** — energy curve of your current listening session
- **Peak Hours** — discover when you listen most across a 24-hour breakdown
- **Music Memory** — 7-day x 24-hour grid of your listening patterns
- **Session Vibe** — mood and energy analysis for your current session
- **Taste Profile** — an energy estimate from track length and explicit tags, plus variety metrics from your top tracks
- **Library Stats** — liked songs count, unique artists, recent additions
- **Top Artists & Tracks** — Spotify’s rankings across short, medium, and long listening ranges
- **Listening Log** — chronological history of recently played tracks
- **Album Mosaic** — visual grid of your recent albums
- **Share Card** — export your stats as a shareable PNG
- **Export JSON** — download raw analytics data for backup or your own analysis

### Smart Notifications

- **Liked Song Alerts** — notifies you when a saved track starts playing
- **Focus Reminders** — gentle nudge after extended listening sessions
- **Fully Configurable** — toggle each notification type independently in Settings

### Keyboard Shortcuts

| Action | Shortcut |
|--------|----------|
| Play / Pause | `Alt + Shift + P` |
| Next Track | `Alt + Shift + Right` |
| Previous Track | `Alt + Shift + Left` |

Customize these at `chrome://extensions/shortcuts`.

---

## Getting Started

ShardTune uses Spotify’s **Personal API** with a **bring-your-own Client ID** model: you register your own Spotify app. There’s no middleman server or telemetry.

> Spotify requires the app owner to have **Premium**. The owner can allowlist up to **five additional users** in the Spotify Developer Dashboard. The account you connect for playback control must also have **Premium**, even if it is not the owner.

### 1. Create a Spotify App

1. Go to the [Spotify Developer Dashboard](https://developer.spotify.com/dashboard)
2. Click **Create App**
3. Name it whatever you want (e.g., `ShardTune`)
4. Add this **Redirect URI**:
   ```
   http://127.0.0.1:43827/spotify/callback
   ```
5. Save and copy your **Client ID**
6. If anyone other than the owner will connect, add their Spotify accounts to the app's user allowlist (up to five).

### 2. Install the Extension

1. Download and extract `shardtune-2.0.0.zip` from the [v2.0.0 release](https://github.com/hett-patell/ShardTune/releases/tag/v2.0.0), or clone this repository.
2. Open `chrome://extensions` (or `brave://extensions`).
3. Enable **Developer mode** and click **Load unpacked**.
4. Select the folder containing `manifest.json`, then pin ShardTune to your toolbar.

**Upgrading an unpacked install?** Extract the ZIP into the existing extension folder and click **Reload** on its entry. Loading a different folder as a new extension starts with separate settings.

### 3. Connect Spotify

1. Click the ShardTune icon in your toolbar
2. Paste your **Client ID** and hit **Save**
3. Click **Connect Spotify** and authorize. If Spotify rejects the Client ID, use **Change Client ID** on the sign-in screen.

Spotify requires you to authorize again after six months. When prompted, open ShardTune and click **Connect Spotify** to reauthorize with the same Client ID.

---

## How It Works

```
popup / dashboard  <──port──>  service worker (MV3)  <──Web API──>  Spotify
                                    |
                             chrome.storage.local
```

- **Auth** — OAuth 2.0 PKCE with loopback redirect. Tokens stored locally, refreshed with a mutex to prevent stampede.
- **Polling** — Respects `429 Retry-After`. If Spotify denies playback access or the playback quota runs out, polling stays paused until you retry from the popup or dashboard. Quota errors in other features do not pause Now Playing.
- **Analytics** — 100% local computation. Peak hours, music memory, and streaks persist through write-through caching so MV3 worker eviction doesn't lose data.
- **Energy Estimate** — ShardTune uses track length and explicit tags as a local heuristic. It is not measured from audio and does not use track popularity, which Spotify’s Personal API does not provide.

---

## Privacy

ShardTune stores its listening analytics locally and calls only Spotify’s documented Web API for Spotify data. There is no analytics server or web-player credential collection. **Disconnect Spotify** removes local listening analytics so they do not carry over to another account. You can also use **Clear Analytics** while connected.

---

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

## Tests

Run `bun test` for local unit and service-worker checks. To exercise the actual popup HTML and JavaScript with mock Spotify data, install Playwright and run `CHROMIUM=/path/to/chromium python tests/catalog_smoke.py`. These checks do not use your Spotify account.

---

## Browser Support

| Browser | Status |
|---------|--------|
| Brave | Primary, recommended |
| Chrome | Fully supported |
| Edge | Fully supported |
| Any Chromium | Should work |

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
| [ShardTune](https://github.com/hett-patell/ShardTune) | Spotify controller + listening analytics (Chrome/Brave) |

---

<div align="center">

**ShardTune** — your music, your data, your browser.

</div>
