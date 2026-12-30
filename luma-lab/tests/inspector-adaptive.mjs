import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium } from "playwright";

const url = new URL(process.env.LUMA_URL || "http://127.0.0.1:5178");
assert.equal(url.hostname, "127.0.0.1");
const shots = process.env.LUMA_INSPECTOR_ARTIFACTS;
if (shots) await mkdir(shots, { recursive: true });

const browser = await chromium.launch();
const screens = [
  { width: 1440, height: 900, touch: false },
  { width: 1024, height: 768, touch: false },
  { width: 1180, height: 820, touch: true },
  { width: 768, height: 1024, touch: true },
  // Browser zoom halves the available CSS pixels while doubling their device size.
  { width: 720, height: 450, touch: false, scale: 2 },
];
const strings = {
  en: {
    hall: "Hall",
    fixtures: "Fixtures",
    scenes: "Scenes",
    control: "Control",
    nav: "Main navigation",
    clear: "Clear selection",
    done: "Done",
    dim: "Dimmer",
  },
  ru: {
    hall: "Зал",
    fixtures: "Приборы",
    scenes: "Сцены",
    control: "Управление",
    nav: "Основные разделы",
    clear: "Снять выделение",
    done: "Готово",
    dim: "Яркость",
  },
};

async function check(locale, { width, height, touch, scale = 1 }) {
  const page = await browser.newPage({
    viewport: { width, height },
    hasTouch: touch,
    isMobile: touch,
    deviceScaleFactor: scale,
  });
  page.setDefaultTimeout(5000);
  const t = strings[locale];
  const actions = [];
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("websocket", (ws) => {
    if (!new URL(ws.url()).pathname.endsWith("/ws")) return;
    ws.on("framesent", ({ payload }) => {
      const { a } = JSON.parse(payload);
      if (a) actions.push(a);
    });
  });
  await page.addInitScript((lang) => localStorage.setItem("luma.language.v1", lang), locale);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const nav = (name) => page.getByRole("navigation", { name: t.nav }).getByRole("button", { name, exact: true });
  const click = (element) => (touch ? element.tap() : element.click());
  const sideDock = page.locator(".inspector-dock.side");
  const fixture = (id) => page.locator(`[data-fixture="${id}"]`);
  const card = (id) => page.locator(`[data-catalog-fixture="${id}"]`);
  const dimmer = page.getByRole("region", { name: t.dim });
  const settled = (ids) =>
    page.waitForFunction(async (ids) => {
      const { bridge } = await import("/src/client.mjs");
      return (
        bridge.state.status?.mock === true &&
        bridge.ready("dim") &&
        !bridge.pending.size &&
        !bridge.state.selecting &&
        String(bridge.state.selected) === String(ids)
      );
    }, ids);
  const noActions = async (operation) => {
    const before = actions.length;
    await operation();
    assert.deepEqual(actions.slice(before), []);
  };
  const noOverflow = async () => {
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    assert(overflow <= 1, `Horizontal overflow: ${overflow}`);
  };
  const header = async () => {
    assert(
      await page.locator(".global-bar .blackout").evaluate((el) => {
        const r = el.getBoundingClientRect();
        return (
          r.height >= 44 &&
          [0.1, 0.5, 0.9].every((f) =>
            el.contains(document.elementFromPoint(r.left + r.width * f, r.top + r.height / 2)),
          )
        );
      }),
    );
  };
  const shot = async (suffix) => {
    if (shots && locale === "en" && scale === 1) {
      await page.screenshot({ path: join(shots, `${suffix}-${width}x${height}.png`) });
    }
  };

  try {
    await page.goto(url.href);
    await settled([]);
    await noOverflow();
    await header();
    const side = width >= 840;
    const idleStage = await page.locator(".stage-viewport").boundingBox();

    // Idle state shows Scenes (Side Scenes Panel on >= 840px, Compact Scenes Deck on < 840px)
    if (side) {
      await sideDock.locator(".hall-scenes-panel.side").waitFor();
    } else {
      await page.locator(".portrait-deck.is-scenes .hall-scenes-panel.compact").waitFor();
    }
    await shot("after");

    // Local navigation between Fixtures and Hall sends zero MA2 actions
    await noActions(async () => {
      await click(nav(t.fixtures));
      await card(9).waitFor();
      await noOverflow();
      await click(nav(t.hall));
      await fixture(9).waitFor();
    });

    // Select fixture 9 -> Side Inspector on >= 840px, Tactile Capsule on < 840px
    await click(fixture(9));
    await settled([9]);
    await dimmer.waitFor();
    const selectedStage = await page.locator(".stage-viewport").boundingBox();

    if (side) {
      await sideDock.locator(".inspector").waitFor();
      // Switching to Scenes in the right dock must preserve fixture selection with zero actions
      await noActions(async () => {
        await click(sideDock.locator(".dock-switcher-bar").getByRole("radio", { name: t.scenes, exact: true }));
        await sideDock.locator(".hall-scenes-panel.side").waitFor();
        await settled([9]);
        await click(sideDock.locator(".dock-switcher-bar").getByRole("radio", { name: `${t.control} (1)`, exact: true }));
        await sideDock.locator(".inspector").waitFor();
      });
      const handle = page.getByRole("separator");
      await noActions(async () => {
        const initial = Number(await handle.getAttribute("aria-valuenow"));
        await handle.press("ArrowRight");
        assert.equal(Number(await handle.getAttribute("aria-valuenow")), initial - 20);
        const r = await handle.boundingBox();
        await page.mouse.move(r.x + r.width / 2, r.y + 100);
        await page.mouse.down();
        await page.mouse.move(r.x + r.width / 2 + 30, r.y + 100, { steps: 4 });
        await page.mouse.up();
        assert(await handle.evaluate((el) => el === document.activeElement));
        assert.equal(Number(await handle.getAttribute("aria-valuenow")), initial - 50);
      });
    } else {
      await page.locator(".portrait-deck.is-capsule .tactile-capsule").waitFor();
      assert.equal(await page.getByRole("separator").count(), 0);
      // Stage MUST NOT collapse when Tactile Capsule opens!
      assert(
        Math.abs(selectedStage.height - idleStage.height) < 80,
        `Portrait stage shrunk unexpectedly: idle=${idleStage.height} selected=${selectedStage.height}`,
      );
      // Opening BottomSheet overlay works locally with zero MA2 actions
      await noActions(async () => {
        await click(page.locator(".capsule-expand"));
        await page.locator(".luma-inspector-sheet").waitFor();
        await click(button(t.done));
        await page.locator(".luma-inspector-sheet").waitFor({ state: "hidden" });
      });
    }
    assert(selectedStage.height >= 120 && selectedStage.width >= 480);
    await header();
    await shot("after-open");

    // Orientation switch and tab switching preserve selection locally with zero actions
    await noActions(async () => {
      if (width === 1440 && scale === 1) {
        const handle = page.getByRole("separator");
        const oldWidth = await handle.getAttribute("aria-valuenow");
        await page.setViewportSize({ width: 768, height: 1024 });
        await page.locator(".portrait-deck.is-capsule").waitFor();
        await page.setViewportSize({ width, height });
        await handle.waitFor();
        assert.equal(await handle.getAttribute("aria-valuenow"), oldWidth);
      }
      if (touch) {
        await page.setViewportSize({ width: height, height: width });
        await page.locator(side ? ".portrait-deck.is-capsule" : ".inspector-dock.side .inspector").waitFor();
        await dimmer.waitFor();
        await settled([9]);
        await header();
        await page.setViewportSize({ width, height });
        await header();
      }
      await click(nav(t.fixtures));
      assert.equal(await card(9).getAttribute("aria-pressed"), "true");
      await dimmer.waitFor();
      await click(nav(t.hall));
      await dimmer.waitFor();
      await settled([9]);
      await header();
    });

    await fixture(10).click({ modifiers: ["Shift"] });
    await settled([9, 10]);

    // Clear selection returns smoothly to Scenes!
    await click(button(t.clear));
    await settled([]);
    if (side) {
      await sideDock.locator(".hall-scenes-panel.side").waitFor();
    } else {
      await page.locator(".portrait-deck.is-scenes").waitFor();
    }
    await noOverflow();
    await header();
    assert.deepEqual(errors, []);
    assert.deepEqual(actions, ["select_fixtures", "select_fixtures", "clear"]);
    console.log(`PASS ${locale} ${width}×${height}${scale === 2 ? " (200%)" : ""}: ${actions.join(", ")}`);
  } finally {
    await page.close();
  }
}

try {
  for (const locale of Object.keys(strings)) {
    for (const screen of screens) await check(locale, screen);
  }
} finally {
  await browser.close();
}
