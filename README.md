<div align="center">

# LUMA

**Visual web lighting console for Art-Net & sACN — with 2D/3D stage view, tablet control, and grandMA2 mode.**  
Design your venue in 2D & 3D, run standalone Art-Net / sACN shows directly from macOS or Windows, or connect to grandMA2 onPC — and operate live from a laptop or any tablet over LAN.

[![Latest Release](https://img.shields.io/github/v/release/coldmoth/luma?label=release&color=7c3aed)](https://github.com/coldmoth/luma/releases/latest)
[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-emerald.svg)](LICENSE)

<br/>

[![Download for Windows (x64)](https://img.shields.io/badge/Download-Windows%2010%2F11%20x64-0078D4?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/coldmoth/luma/releases/latest/download/ma2-panel-win.zip)
[![Download for macOS Apple Silicon](https://img.shields.io/badge/Download-macOS%20Apple%20Silicon%20(M1--M4)-111827?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/coldmoth/luma/releases/latest/download/LUMA-macos-arm64.dmg)
[![Download for macOS Intel](https://img.shields.io/badge/Download-macOS%20Intel-374151?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/coldmoth/luma/releases/latest/download/LUMA-macos-x86_64.dmg)

<sub>**Latest Beta (`v3.8.0-beta.2`):** [Windows x64](https://github.com/coldmoth/luma/releases/download/v3.8.0-beta.2/ma2-panel-win.zip) · [macOS Apple Silicon (M1–M4)](https://github.com/coldmoth/luma/releases/download/v3.8.0-beta.2/LUMA-macos-arm64.dmg) · [macOS Intel](https://github.com/coldmoth/luma/releases/download/v3.8.0-beta.2/LUMA-macos-x86_64.dmg)</sub>

[**Install Guide (macOS / Windows)**](#quick-start) · [**Releases & Changelog**](https://github.com/coldmoth/luma/releases) · [**Documentation**](docs/README.md) · [**Быстрый старт (RU)**](docs/QUICKSTART-RU.md)

</div>

---

![LUMA live demo: 3D hall orbit, scene switching, Blinder flash, chaser wave, 2D view, and Blackout](docs/images/luma-hero.webp)

<p align="center"><sub>Standalone Art-Net show running in LUMA: 3D venue orbit, live scene fades, Blinder flash pad, step chaser, 2D stage view, and reversible Blackout.</sub></p>

---

## Key Capabilities

| Area | What LUMA Does |
| :--- | :--- |
| **Standalone Art-Net & sACN** | Direct Art-Net (unicast / broadcast) and sACN DMX output with no external console required, Art-Net In Merge (`HTP` / `LTP`), step-by-step **Home → Hall** Setup Wizard, Anzhee Eventure `.pro` & `.luma.json` import, and a 1-click Demo Hall |
| **2D & 3D Interactive Venue** | Trusses, volumetric 3D beams intersected against stage and walls, live DMX readback, 16-bit Focus Markers, Followspot tracking, Dimmer, RGBW/HEX color wheel, Pan/Tilt XY pad, Zoom/Focus/Strobe, and Fixture Lock |
| **Concert Desk & Chaser Studio** | Exclusive Scenes, independent Layers, hold-to-fire Flash / Blinder pads with smooth fades, visual `1 → 2 → 3` Chaser Studio, Tap Tempo / BPM / Downbeat sync, Undo, and reversible Global Blackout |
| **Tablet & Multi-Device Ready** | Dark-hall responsive UI in **English** and **Russian** (`EN` / `RU`), touch-safe controls with zero layout shift, and instant LAN QR pairing from iPad, Android tablets, or laptops |
| **grandMA2 onPC Mode** | Optional grandMA2 onPC mode (Telnet + DMX readback) with `protect_desk` read-only guard, local scenes, fixture/executor allowlists, and grandMA2 Layout XML import |

---

## Interface Overview

### 3D Hall View, Trusses & Volumetric Beams
Inspect your rig from any angle (`Orbit 3D` or `Cmd`/`Ctrl` + drag), preview volumetric 3D beams and trusses, aim moving heads at stage Focus Markers, and adjust selected fixtures in the Inspector.

![LUMA 3D Hall View with trusses, volumetric beams, focus markers, and fixture Inspector](docs/images/luma-3d-hall.png)

### 2D Stage Console, Quick Scenes & Flash Pads
Run shows from a clean top-down stage plan alongside Quick Scenes, Chasers, Layers, and hold-to-fire Blinder pads with live DMX feedback, Grandmaster, Tap Tempo, and reversible Blackout.

![LUMA 2D Stage Console with Quick Scenes, active scene readback, Chasers, and Blinder flash pad](docs/images/luma-stage-console.png)

### Chaser Studio
Build effects and step chasers right on the stage map with visual `1 → 2 → 3` fixture routing, group presets, BPM wave previews, and live hall highlight.

![LUMA Chaser Studio with numbered fixture routing and pattern generator](docs/images/luma-chaser-studio.png)

---

## Quick Start

### macOS

**One-line install (recommended, no Gatekeeper prompt):**

```sh
curl -fsSL https://raw.githubusercontent.com/coldmoth/luma/main/install.sh | sh
```

This installs **`LUMA.app`** (with embedded Python 3.12) into `/Applications`, starts the native menu bar app, and opens LUMA in your browser.

**Or install from a disk image:** download [LUMA for Apple Silicon (M1–M4)](https://github.com/coldmoth/luma/releases/latest/download/LUMA-macos-arm64.dmg) or [LUMA for Intel Mac](https://github.com/coldmoth/luma/releases/latest/download/LUMA-macos-x86_64.dmg) and drag `LUMA.app` into Applications. Shows and settings are stored in `~/Library/Application Support/LUMA` and preserved across updates.

### Windows 10 / 11 x64

The Windows bundle includes embedded Python 3.12 — no separate Python installation or terminal setup is needed.

1. Download [**ma2-panel-win.zip**](https://github.com/coldmoth/luma/releases/latest/download/ma2-panel-win.zip) *(archive filename kept for in-app updater compatibility)* or pick any build from [Releases](https://github.com/coldmoth/luma/releases).
2. Extract the folder to a writable directory (outside `Program Files` or OneDrive).
3. Double-click **`start.bat`**, pick **Art-Net / sACN**, **grandMA2**, or **Demo**, and keep the console window open.
4. Open [http://127.0.0.1:8080](http://127.0.0.1:8080) in Chrome or Edge — or scan the LAN QR code in **Settings** from a tablet.

> **Try without hardware:** pick **Demo (Mock)** on launch, or load the built-in **Demo Hall** in Art-Net mode to explore 2D/3D lighting, scenes, and chasers offline.

<details>
<summary><strong>In-app updates &amp; upgrading from older Windows versions (v3.2 – v3.7.0)</strong></summary>

Updates install directly inside LUMA via **Settings → Program update** (with SHA-256 verification, version picker, and automatic rollback), preserving all shows, layouts, and settings. Full release history is in [docs/CHANGELOG.md](docs/CHANGELOG.md) and [GitHub Releases](https://github.com/coldmoth/luma/releases).

- **Upgrading on Windows from `v3.7.0` or earlier:** because the repository moved to `coldmoth/luma`, perform a one-time manual update using the [USB updater (`ma2-panel-update-usb.zip`)](https://github.com/coldmoth/luma/releases/latest/download/ma2-panel-update-usb.zip); subsequent updates will work in-app again.
- **Details & offline USB rollback:** see [Update channels & verification](docs/online-updates.md) and [USB update guide (RU)](docs/update-usb.txt).

</details>

---

## Roadmap / What's Next

LUMA is actively developed as a standalone visual Art-Net / sACN console with grandMA2 as a supported mode:

- **`v3.8` — LIVE Mode & Tablet-First Console:** dedicated Preparation / LIVE toggle with exit guard, streamlined tablet Concert Desk geometry, Group Master faders (`Front`, `Back`, `Wash`, `Heads`, `Blinders`), and structured scene banks.
- **`v3.9` — Unified Actions & Show Engine:** single Actions registry (`press` / `release` / `hold`) powering UI and hotkeys, reusable Color / Position / Beam Palettes, sequential Cue Stack (`GO` / `BACK`), and Blind Editor.
- **`v4.0` — Hardware MIDI Controllers:** native backend MIDI support (Mac / Windows + physical controller + iPad simultaneously), MIDI Learn, Soft Takeover, LED feedback, and starter controller profiles.

---

## Requirements

- **OS:** macOS 12+ (Apple Silicon or Intel) or Windows 10 / 11 x64
- **Lighting Output:** Art-Net / sACN DMX node (standalone mode) **or** grandMA2 onPC 3.9 (tested through 3.9.63.11) with Telnet Remote enabled
- **Browser:** Modern Chrome, Edge, or Safari (desktop or tablet on a trusted local network)

---

## Documentation

- [Быстрый старт: от скачивания до зала (RU)](docs/QUICKSTART-RU.md)
- [Documentation Home](docs/README.md) · [Product Overview](docs/PRODUCT.md) · [Changelog (RU)](docs/CHANGELOG.md)
- [Installation & Rollback](docs/SETUP.md) · [Tablet Setup](docs/TABLET.md) · [In-app Updates](docs/online-updates.md)
- [First Connection to grandMA2](docs/FIRST-CONNECTION.md) · [User Guide](docs/USAGE.md) · [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Repository Structure & Update Compatibility](docs/repository-structure.md)

---

## License

Released under the [GNU GPL v3](LICENSE) (`GPL-3.0-only`).

An independent open-source project, not affiliated with MA Lighting. grandMA2 and MA Lighting are trademarks of their respective owners.
