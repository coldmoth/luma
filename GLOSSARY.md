# LUMA Domain Glossary

Единый словарь терминов для агентов, делегатов и ревью в репозитории `luma/`. Используй эти названия в коде, тестах, ТЗ и обсуждениях.

## Режимы работы и паритет

- **grandMA2 Mode (`bridge.py`)**: управление консолью grandMA2 / onPC по telnet/WebSocket через `ma2panel/bridge.py` (`commands.py`, `safety.py`, `focus.py`).
- **Art-Net / sACN Mode (`artnet_server.py`)**: прямое DMX-управление световыми приборами без консоли MA2 (`artnet_driver.py`, `artnet_effects.py`, `artnet_shows.py`, `artnet_merge.py`).
- **Demo / Mock Mode (`mock.py`, `artnet_demo.py`, `luma-lab/scripts/mock_backend.py`)**: локальный симулятор без реального железа для разработки и демонстрации.
- **Mode Parity (Паритет режимов)**: обязательное правило — новая фича или правка UI/UX должна одинаково работать в grandMA2, Art-Net/sACN и Demo (если есть техническое ограничение одного режима — оно явно согласуется).

## Световые и операторские сущности

- **Fixture (Прибор)**: отдельная световая единица с адресом/патчем, каналами (Dimmer, RGBW/Color, Pan/Tilt, Shutter/Strobe, Zoom и др.) и позицией в зале.
- **Group (Группа)**: именованный набор приборов для быстрого выбора и управления.
- **Group Master (`group_masters.py`)**: мастер-ограничитель яркости для группы приборов.
- **Scene (Сцена)** *(в русском UI НЕ писать «cue»)*: сохранённое световое состояние, которое оператор запускает или выключает. На стороне MA2 может мапиться на Executor/Cue, в Art-Net — на `artnet_shows.py` / `scene_runtime.py`.
- **Layer (Слой)**: параллельно активное состояние/эффект поверх базовой сцены (в русском UI — «Слой»).
- **Chaser (Чейзер)**: пошаговая последовательность световых шагов с темпом/BPM (`ChaserStudio.jsx`, `chaserPatterns.mjs`).
- **Effect (Эффект)**: динамическая модуляция параметров приборов во времени (`artnet_effects.py`, `ArtNetEffectStudio.jsx`, живое 60 FPS превью в `effectPreview.mjs`).
- **Flash (Вспышка)**: кратковременное удержание/выброс света (в русском UI — «Вспышка»).
- **Lock / Freeze (Зафиксировать / Замок)**: защита выбранных приборов от случайных изменений (`LockedFixturesBanner.jsx`).
- **Readback**: обратная связь о текущих значениях каналов/статусе от MA2 или DMX-движка (`diagnostic_readback.py`). Отсутствие свежего readback **не должно** скрывать базовые контролы (например, слайдер Dimmer) — статус источника показывается отдельно.
- **Focus (`focus.py`, `FocusCalibrator.jsx`)**: наведение и калибровка Pan/Tilt подвижных приборов.
- **Show / Show Plan (`show_files.py`, `show_plans.py`, `show_transfer.py`, `anzhee_import.py` / `anzhee_export.py`)**: файл шоу, план зала и импорт/экспорт конфигурации (включая формат Anzhee и `layout_xml.py`).

## Интерфейс и архитектура (`luma-lab/`)

- **Hall / Stage (`Stage.jsx`, `src/hall/`)**: 2D/3D-план зала с приборами, выделением и живой визуализацией лучей (`beam3d.mjs`).
- **Inspector / InspectorDock (`Inspector.jsx`, `InspectorDock.jsx`)**: панель управления выбранными приборами. Локальный UI-контекст — должна открываться/сворачиваться всегда, независимо от статуса подключения MA2.
- **ScenesDesk (`ScenesDesk.jsx`, `Scenes.jsx`)**: операторский пульт запуска сцен, слоёв и чейзеров.
- **Active Output (`ActiveOutputDrawer.jsx`, `ActiveCuesView.jsx`)**: список активных в данный момент сцен/слоёв/эффектов.
- **Design System**: `@astryxdesign/core` + `lumaTheme` (`src/theme/luma.js`, `src/theme/luma.css`). Новые контролы строятся из компонентов Astryx, без сырых `<button>`/`<select>`.
- **Zero Layout Shift**: клик по вкладке, кнопке или замку не должен сдвигать сам нажатый элемент под курсором.

## Ключевые швы (Seams) и границы сборки

- **`_data_dir()` (`ma2panel/bridge.py`)**: динамическое вычисление каталога пользовательских данных (`bridge.log`, `backups/`, `field-data/auto`) — не кешировать на уровне импорта, чтобы не ломать `monkeypatch` `bridge.HERE` в `pytest`.
- **Frontend API Seam (`luma-lab/src/client.mjs`)**: единая точка общения UI с бэкендом (`bridge.py` / `artnet_server.py` / `mock_backend.py`).
- **Две сборки фронтенда**:
  - `luma-lab/dist/` (`npm run build` в `luma-lab/`) — локальная разработка на `http://localhost:8080` (`luma_ondemand.py`).
  - `static/luma/` (строго с `LUMA_HALL_VERSION=...`) — встроенная релизная сборка без `DesignLab`.
- **Монолиты под постепенный распил**: `ma2panel/bridge.py`, `luma-lab/src/styles.css`, `luma-lab/src/Stage.jsx` — новую нетривиальную логику выносить в отдельные глубокие модули.
