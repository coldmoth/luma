# Product

<!-- impeccable:product-schema 1 -->

## Platform

Local desktop server (`macOS` native menu bar app `LUMA.app` / `Windows` standalone bundle with embedded Python 3.12 + FastAPI/WebSocket backend) serving a responsive web UI built with React, Vite, and the Astryx design system (`@astryxdesign/core` + `lumaTheme`, compiled into `static/luma/`).

## Users

- **Venue lighting operators** and **trained assistants** who understand stage lighting (wash, front/back light, moving heads, blinders, scenes, chasers) and want a fast, visual console that works out of the box without configuring custom layouts from scratch or memorizing legacy console syntax.
- Operators running standalone **Art-Net / sACN** rigs (including merging with an existing house desk) as well as operators controlling **grandMA2 onPC** over a local network.

## Product Purpose

**LUMA** is a standalone visual web lighting console for **Art-Net / sACN** with an interactive 2D/3D venue view, tablet-ready live control, and **grandMA2 onPC** as an optional connection mode. Operators can prepare a show offline (or start from the built-in Demo Hall / `.pro` / `.luma.json` / MA2 patch), place trusses, fixtures, and focus markers on the hall plan, program scenes, layers, flash pads, and chasers, and run live shows from a laptop or any tablet on the venue LAN.

## Operating Context

- **Live operation:** tablet in landscape (`1024×768`, `1180×820`, iPad / Android tablet) or laptop in a darkened hall — low glare, high contrast, predictable touch targets, zero layout shift under the finger/cursor.
- **Preparation & layout:** macOS or Windows laptop with mouse/trackpad for truss placement, 3D beam inspection, focus calibration, and chaser routing.
- **Network & access:** trusted venue LAN (paired via Settings LAN QR code); built-in safety guards protect live DMX output without blocking local inspection.
- **Languages:** bilingual **English** and **Russian** (`EN` / `RU`), switchable at runtime.

## Capabilities and Constraints

- **Control modes:**
  - **Standalone Art-Net / sACN:** direct unicast/broadcast Art-Net and sACN DMX engine, built-in effects & step chasers, smooth `flash_mode` fades, **Art-Net In Merge** (`HTP` / `LTP LUMA` / `LTP External`), **Home → Hall** Setup Wizard, safe single-fixture test with server-side TTL, Anzhee Eventure `.pro` & `.luma.json` import, and 1-click Demo Hall.
  - **grandMA2 onPC:** Telnet + DMX readback bridge, `protect_desk` read-only mode, explicit fixture/executor allowlists, local scenes, and grandMA2 Layout XML import.
  - **Offline Demo (Mock):** full simulated rig and DMX readback for rehearsal and testing without hardware.
- **Workspace sections:**
  - **Hall (2D / 3D):** interactive venue map with trusses, volumetric 3D beams, 16-bit Focus Markers, Followspot tracking, Fixture Lock, and side Inspector (`Dimmer`, `RGBW/HEX` color wheel, `Pan/Tilt`, `Zoom`, `Focus`, `Strobe`) alongside Quick Scenes.
  - **Fixtures & Groups:** logical venue groups (`Front`, `Back`, `Wash`, `Heads`, `Blinders`) and multi-select fixture controls.
  - **Scenes / Concert Desk & Chaser Studio:** separated exclusive Scenes, independent Layers, hold-to-fire Flash / Blinder pads, visual `1 → 2 → 3` Chaser Studio, Tap Tempo / BPM / Downbeat sync, Undo, and reversible Global Blackout.
  - **Layout:** hall dimensions, trusses, fixture coordinates/heights (`Z`), and focus marker calibration.
  - **Settings:** mode switching, Art-Net/MA2 connection & diagnostics, LAN QR pairing, interface density presets, and verified in-app updates with rollback.
- **Safety & honesty invariants:**
  - Selecting fixtures and opening/closing the Inspector is local UI state and always works regardless of backend readiness.
  - Global Blackout applies **after** Art-Net Merge, locks, and mutes, zeroing light-output roles (`dimmer`, `RGBW`, `amber`, `UV`, `strobe`, `shutter`) without disturbing Pan/Tilt or unpatched channels.
  - Stale WebSocket / failed UDP DMX output immediately drops the green "Live" state and blocks blind commands rather than silently pretending to transmit.
  - Show/config data lives in a dynamic user data directory (`~/Library/Application Support/LUMA` on macOS, portable folder on Windows) and is preserved across app updates.

## Product Principles

1. **Ready out of the box:** an operator gets from launch to live light in minutes without building a custom UI from scratch.
2. **Zero layout shift under the cursor:** clicking tabs, locks, scenes, or Blackout never moves the pressed control out from under the finger or mouse.
3. **No destructive single tap:** Blackout requires arming/confirmation; destructive edits and show loads state their target explicitly.
4. **Honest connection and readback state:** measured DMX/connection health is always visible and never faked by cached UI values.
5. **Dark-hall ergonomics:** Astryx dark theme (`lumaTheme`), clean human language without console jargon, and uncluttered live workspace.

## Accessibility & Inclusion

- Minimum `44 px` touch targets (`≥ 48 px` for primary live controls such as Blackout/Restore on tablet viewports `768–1080 px`).
- Full mouse, touch, and keyboard support (hotkeys + Escape cancellation); respects reduced-motion preferences.
