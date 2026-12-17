<div align="center">

# LUMA (`ma2-panel`)

**Stage-first web lighting console for Art-Net / sACN and grandMA2 onPC**  
Control your venue in 2D & 3D, run standalone Art-Net / sACN shows or connect to grandMA2 onPC, aim moving heads with calibrated focus markers, build chasers, and operate live shows from Windows, macOS, or any tablet over LAN.

[![Latest Stable](https://img.shields.io/github/v/release/coldmoth/luma?label=stable&color=7c3aed)](https://github.com/coldmoth/luma/releases/latest)
[![Pre-release](https://img.shields.io/github/v/release/coldmoth/luma?include_prereleases&label=beta&color=0ea5e9)](https://github.com/coldmoth/luma/releases)
[![Windows](https://img.shields.io/badge/Windows-10%2F11%20x64-1f2937)](https://github.com/coldmoth/luma/releases/latest/download/ma2-panel-win.zip)
[![macOS](https://img.shields.io/badge/macOS-Apple%20Silicon%20%2F%20Intel-1f2937)](#macos)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-emerald.svg)](LICENSE)

[**Download for macOS**](#macos) · [**Download for Windows**](https://github.com/coldmoth/luma/releases/latest/download/ma2-panel-win.zip) · [**All Releases & Betas**](https://github.com/coldmoth/luma/releases) · [**Documentation**](docs/README.md) · [**Русский Changelog**](docs/CHANGELOG.md)

[**Быстрый старт: от скачивания до зала (RU)**](docs/QUICKSTART-RU.md)

</div>

---

## Interface Overview

### 3D Hall View, Trusses & Calibrated Focus Markers
Inspect your rig from any angle (`Ctrl`/`Cmd` + drag orbit), see volumetric 3D beams intersected against the stage and walls, and aim calibrated moving heads at stage targets in one click.

![LUMA 3D Hall View with trusses, volumetric beams, focus markers, and Moving Heads inspector](docs/images/luma-3d-hall.png)

### 2D Stage Console, Concert Desk, Flash & Live BPM
Operate the venue from a top-down stage map or the multi-fader Concert Desk with live dimmer/color readback, Tap Tempo / Downbeat sync, Grand Master feedback, reversible Blackout, Fixture Lock, and dedicated Flash / Blinder pads.

![LUMA 2D Stage Console with active scene readback, Quick Scenes, Chasers, and Blinder flash pad](docs/images/luma-stage-console.png)

### Chaser Studio
Build chasers right on the stage map with visual `1 → 2 → 3` route arrows, automatic or click-to-pick fixture ordering, live hall check (`Highlight`), BPM wave preview, pattern presets, and step-by-step live recording.

![LUMA Chaser Studio showing numbered fixture route arrows and dimmer pattern generator](docs/images/luma-chaser-studio.png)

---

## What's New in `v3.7.1`

- **Native macOS App (`LUMA.app`), DMG & 1-Line Installer** — standalone disk images for Apple Silicon (`M1–M4`) and Intel with embedded Python 3.12, a native menu bar app (status, browser launch, mode switcher, data folder, logs, restart), `~/Library/Application Support/LUMA` data storage, and `install.sh` with zero Gatekeeper prompts.
- **Art-Net Setup Wizard ("Home → Hall")** — step-by-step workflow to prepare and back up shows (`.luma.json`), configure network & DMX/Merge with node discovery, run a safe 50% single-fixture check, and go LIVE without localhost/unsaved-config pitfalls.
- **Standalone Art-Net / sACN Mode** — drive fixtures directly over Art-Net (unicast/broadcast) or sACN without grandMA2 onPC, with built-in effects/chaser engine, smooth `flash_mode` fades, Art-Net In Merge (`HTP` / `LTP`), network diagnostics, Anzhee Eventure `.pro` import, and a 1-click Demo Hall for cold start.
- **Concert Desk, Chaser Studio, 3D Hall & Focus Markers** — separate Scenes, non-exclusive Layers, Chasers, and Flash/Blinder buttons, visual `1 → 2 → 3` fixture routing, 2.5D/3D hall and truss editor with real 3D beam geometry, 16-bit moving-head calibration, and live Followspot tracking.
- **grandMA2 Safety & In-App Rollback** — `protect_desk` read-only mode, local scenes, anti-bounce adaptive DMX readback, Show Dirty guard, and in-app version picker with safe rollback.

> Upgrading on Windows from `v3.7.0` or earlier? Because the repository moved to `coldmoth/luma`, perform a one-time manual update to `v3.7.1` using the [USB updater](https://github.com/coldmoth/luma/releases/latest/download/ma2-panel-update-usb.zip); subsequent updates will work in-app again.

---

## Key Features

| Area | Capabilities |
| :--- | :--- |
| **Control Modes** | Standalone **Art-Net / sACN** (with Art-Net In Merge, `.pro` import & Demo Hall), **grandMA2 onPC** (Telnet + DMX readback), and offline **Demo (Mock)** |
| **Stage & Fixtures** | 2D / 3D interactive venue map, trusses, live DMX readback, Dimmer, RGBW/HEX color wheel, Pan/Tilt XY pad, Zoom, Focus, Strobe, Fixture Lock, custom fixture icons & groups |
| **Concert Desk & Chasers** | Exclusive Scenes, independent Layers, Chaser Studio, Flash / Blinder pads with configurable fades, BPM / Tap Tempo / Downbeat, Undo, and reversible Global Blackout |
| **Focus & Layout** | 16-bit Focus Markers, live Followspot tracking, snap-to-truss Layout editor, and grandMA2 Layout XML / Anzhee `.pro` import |
| **Safety & Reliability** | `protect_desk` guard, explicit fixture/executor allowlists, confirmed readback indicators, safe empty-slot search, version picker & automatic rollback on failed updates |
| **Multi-device & Bilingual** | Windows, macOS, and tablet-ready responsive UI via LAN QR in **English** and **Russian** (`EN` / `RU`) |

---

## Getting Started (New Installation)

### Windows 10 / 11 x64 (Standalone Bundle)
The Windows release bundle includes embedded Python 3.12 and all runtime dependencies — **no separate Python installation or terminal setup is required**.

1. Download [**ma2-panel-win.zip**](https://github.com/coldmoth/luma/releases/latest/download/ma2-panel-win.zip) (stable) or pick a version from [Releases](https://github.com/coldmoth/luma/releases).
2. Extract the entire `ma2-panel` folder to a writable directory (outside `Program Files` or OneDrive).
3. Double-click the outer **`start.bat`** next to the `program` folder, choose your mode (**Art-Net / sACN**, **grandMA2**, or **Demo**), and keep its window open.
4. For grandMA2, complete the first-run setup wizard; for Art-Net, load the built-in Demo Hall or import a `.pro` / `.luma.json` show.
5. Open LUMA in Chrome or Edge at [http://127.0.0.1:8080](http://127.0.0.1:8080) (or scan the LAN QR code in Settings from a tablet).

### macOS

**Quick install (recommended, no macOS security prompt).** Paste this command into Terminal and press Enter.

```sh
curl -fsSL https://raw.githubusercontent.com/coldmoth/luma/main/install.sh | sh
```

The installer puts LUMA.app in Applications, starts the menu bar app, and opens LUMA in your browser. You can close Terminal after installation.

**Install from a disk image.** Download [LUMA for Apple Silicon (M1–M4)](https://github.com/coldmoth/luma/releases/latest/download/LUMA-macos-arm64.dmg) or [LUMA for Intel Mac](https://github.com/coldmoth/luma/releases/latest/download/LUMA-macos-x86_64.dmg), open the disk image, and drag LUMA into Applications. If macOS blocks the first launch, go to **System Settings → Privacy & Security → Open Anyway**.

Your shows and settings stay in `~/Library/Application Support/LUMA` when you update. To update on Mac, run the installer again or replace LUMA.app with the new version from the disk image.

> To explore LUMA offline without hardware, pick **Demo (Mock)** in the startup menu or run `program/start-mock.bat`.

---

## In-app Updates

Starting with `v3.3.2` and `v3.4.0`, updates install **directly inside LUMA** on the bridge computer while preserving all settings, shows, layouts, passwords, and backups:

1. Open LUMA locally on the bridge PC (`http://127.0.0.1:8080`) → **Settings → Program update**.
2. Click **Check for updates** (*«Проверить обновления»*), review the changelog, and click **Update** (*«Обновить»*).
3. *(Optional)* Enable **Receive test updates** (*«Получать тестовые обновления»*) only if you want beta prereleases, or expand **Version picker / Rollback** to switch between compatible releases.

| Current Version | How to Update |
| :--- | :--- |
| **`v3.4.0`** / **`v3.6.0-beta.*`** | **In-app** via Settings → Program update. No USB kit needed. |
| **`v3.4.0-beta.2`** | **In-app** via `http://127.0.0.1:8080/settings.html` (close other LUMA tabs first; see [online-updates.md](docs/online-updates.md)). |
| **`v3.3.0` – `v3.3.2`** | **In-app** to `v3.4.0` first, then **In-app** to `v3.7.0`. |
| **`v3.2.0` – `v3.2.4`** or offline PC | Use the external [**USB updater**](https://github.com/coldmoth/luma/releases/latest/download/ma2-panel-update-usb.zip) (`update-usb.bat`). See [update-usb.txt](docs/update-usb.txt). |

Every in-app update verifies HTTPS origin, SHA-256 checksums, complete file manifests, runtime compatibility, and CI quality evidence, and automatically rolls back if startup verification fails. Details: [Update channels & verification](docs/online-updates.md).

---

## Requirements

- **OS:** Windows 10 / 11 x64 (standalone ZIP) or macOS 12 or later (Apple Silicon or Intel)
- **Lighting output:** Art-Net / sACN DMX node (standalone mode) **or** grandMA2 onPC 3.9 (tested through 3.9.63.11) with Telnet Remote enabled
- **Browser:** Modern Chrome, Edge, or Safari (desktop or tablet on a trusted local network)

---

## Documentation

- [Быстрый старт: от скачивания до зала (RU)](docs/QUICKSTART-RU.md)
- [Documentation Home](docs/README.md)
- [Installation & Rollback](docs/SETUP.md)
- [First Connection to grandMA2](docs/FIRST-CONNECTION.md)
- [Tablet Setup](docs/TABLET.md)
- [User Guide](docs/USAGE.md)
- [In-app Updates & Test Channel](docs/online-updates.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Repository Structure & Update Compatibility](docs/repository-structure.md)
- **Русская документация:** [История изменений (CHANGELOG)](docs/CHANGELOG.md) · [Инструкция USB-обновления и отката](docs/update-usb.txt)

---

## License

Released under the [GNU GPL v3](LICENSE) (`GPL-3.0-only`).

An independent open-source project, not affiliated with MA Lighting. grandMA2 and MA Lighting are trademarks of their respective owners.
