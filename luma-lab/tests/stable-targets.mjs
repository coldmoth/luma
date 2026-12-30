import assert from "node:assert/strict";
import { chromium } from "playwright";
import { en, ru } from "../src/messages.mjs";

const url = new URL(process.env.LUMA_URL || "http://127.0.0.1:5178");
assert.equal(url.hostname, "127.0.0.1");

async function snapshot(locator) {
  await locator.waitFor();
  return locator.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height, point: { x: x + width / 2, y: y + height / 2 } };
  });
}

async function assertHit(locator, point, label) {
  assert(await locator.evaluate((element, { x, y }) =>
    element.contains(document.elementFromPoint(x, y)), point), `${label}: lost original hit point`);
}

async function measure(page, targets) {
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  return Promise.all(Object.entries(targets).map(async ([name, locator]) => {
    const box = await snapshot(locator);
    await assertHit(locator, box.point, name);
    return { name, locator, box };
  }));
}

async function assertStationary(targets, state) {
  for (const { name, locator, box } of targets) {
    const after = await snapshot(locator);
    const label = `${state} / ${name}`;
    for (const key of ["x", "y", "width", "height"]) {
      assert(Math.abs(box[key] - after[key]) <= 0.5,
        `${label} ${key}: ${box[key]} -> ${after[key]}`);
    }
    await assertHit(locator, box.point, label);
  }
}

async function mockSocket(page) {
  let socket, status, output, statusOverride;
  let sceneIds = [];
  let rejectedSaves = 0;
  await page.routeWebSocket("**/ws", (client) => {
    socket = client;
    const server = client.connectToServer();
    client.onMessage((frame) => {
      const request = JSON.parse(frame);
      if (request.a === "hall_save") {
        rejectedSaves++;
        client.send(JSON.stringify({ request_id: request.request_id, ok: false, code: "plan_revision" }));
      } else {
        server.send(frame);
      }
    });
    server.onMessage((frame) => {
      const message = JSON.parse(frame);
      if (message.config) sceneIds = message.config.scenes.map(({ id }) => id);
      if (message.status) {
        status = message.status;
        message.status = { ...status, ...statusOverride };
      }
      client.send(JSON.stringify({ ...message, ...output }));
    });
  });
  const send = (patch) => socket.send(JSON.stringify(patch));
  return {
    activeOutput(count) {
      assert(sceneIds.length >= count && sceneIds.length > 0);
      output = {
        running: Object.fromEntries(sceneIds.map((id, i) => [id, i < count])),
        running_meta: Object.fromEntries(sceneIds.map((id) => [id, { source: "ma2", freshness: "fresh" }])),
        flashing: [],
      };
      send(output);
    },
    setStatus(phase, alert = false) {
      statusOverride = {
        blackout: { ...status.blackout, phase },
        artnet: { ...status.artnet, error: alert ? "test output failure" : null },
      };
      send({ status: { ...status, ...statusOverride } });
    },
    get rejectedSaves() { return rejectedSaves; },
  };
}

async function checkHeader(page, mock, nav, messages) {
  const header = page.locator(".shell-global-bar");
  const counter = header.locator("[data-active-drawer-trigger]");
  const blackout = header.locator("button.blackout");
  const badge = header.locator(".main-nav .nav-count-badge");
  const status = header.locator(".shell-status");
  mock.activeOutput(0);
  await badge.waitFor({ state: "hidden" });
  const initialCount = await counter.getAttribute("aria-label");
  const targets = { counter, blackout, status };
  for (const key of ["hall", "scenes", "layout", "fixtures", "settings"]) {
    targets[key] = nav(key);
  }
  const before = await measure(page, targets);

  mock.activeOutput(2);
  await badge.getByText("2", { exact: true }).waitFor();
  assert.notEqual(await counter.getAttribute("aria-label"), initialCount);
  await assertStationary(before, "active output");
  const activeBadge = await measure(page, { "active scene count": badge });

  mock.setStatus("active");
  await header.locator("button.blackout.active").waitFor();
  await assertStationary([...before, ...activeBadge], "blackout");

  mock.setStatus("active", true);
  await status.locator(".shell-status-text").getByText(messages["artnet.outputError"], { exact: true }).waitFor();
  await status.getByRole("alert").getByText(messages["artnet.outputError"], { exact: true }).waitFor();
  await assertStationary([...before, ...activeBadge], "output alert");
  mock.setStatus("idle");
}

async function checkLayout(page, mock, nav, messages) {
  await nav("layout").click();
  await page.locator(".layout-geometry > summary").click();
  const geometry = page.locator(".layout-geometry-form");
  await geometry.getByRole("spinbutton", { name: messages["layout.roomWidth"], exact: true }).fill("30");
  const save = geometry.getByRole("button", { name: messages["layout.saveGeometry"], exact: true });
  await save.scrollIntoViewIfNeeded();
  const toolbar = page.locator(".layout-toolbar");
  const buttons = await toolbar.getByRole("button").all();
  assert(buttons.length > 0);
  const before = await measure(page, {
    save, toolbar,
    ...Object.fromEntries(buttons.map((button, i) => [`layout toolbar button ${i + 1}`, button])),
  });
  await save.click();
  const error = toolbar.locator(".layout-status.error");
  await error.waitFor();
  assert((await error.innerText()).includes(messages["layout.saveFailedHint"].split("{error}")[1]));
  assert.equal(mock.rejectedSaves, 1);
  await assertStationary(before, "plan save error");
}

async function checkChaser(page, nav, messages) {
  await nav("hall").click();
  const hall = page.locator(".page-hall");
  const fixture = (id) => hall.locator(`[data-fixture="${id}"]`);
  if (!(await fixture(9).evaluate((element) => element.classList.contains("selected")))) {
    await fixture(9).click();
  }
  await fixture(10).click({ modifiers: ["Shift"] });
  await hall.locator('[data-fixture="10"].selected').waitFor();
  await nav("scenes").click();
  await page.locator(".scenes-create-trigger").click();
  await page.getByText(messages["scenes.createChaser"], { exact: true }).click();

  const studio = hall.locator(".chaser-studio");
  const toolbar = studio.locator(".chaser-studio-head");
  const mode = (key) => toolbar.getByRole("radio", { name: messages[`chaser.mode${key}`], exact: true });
  const stage = hall.locator(":scope > .stage-card");
  const split = await measure(page, { stage, studio, toolbar, close: toolbar.locator(".chaser-studio-close") });
  const [stageHeight, studioHeight] = split.map(({ box }) => box.height);
  assert(Math.abs(stageHeight - (stageHeight + studioHeight) * 0.6) <= 0.5,
    `expected a 60/40 hall/editor split, got ${stageHeight}px / ${studioHeight}px`);

  const tabs = { pattern: mode("Pattern"), live: mode("Live"), scenes: mode("Scenes") };
  await mode("Scenes").click();
  await assertStationary(split, "switched to scene steps");
  const sceneControls = await measure(page, tabs);
  await studio.locator(".chaser-source-chip").first().click();
  await studio.locator(".chaser-order-chip").first().waitFor();
  await assertStationary([...split, ...sceneControls], "edited scene steps");

  await mode("Pattern").click();
  const preview = studio.locator(".effect-preview-header button");
  await preview.scrollIntoViewIfNeeded();
  const previewControls = await measure(page, { ...tabs, "preview toggle": preview });
  await preview.getByText(messages["artnet.livePreview.pause"], { exact: true }).waitFor();
  await preview.click();
  await preview.getByText(messages["artnet.livePreview.play"], { exact: true }).waitFor();
  await assertStationary([...split, ...previewControls], "preview paused");
  await preview.click();
  await preview.getByText(messages["artnet.livePreview.pause"], { exact: true }).waitFor();
  await assertStationary([...split, ...previewControls], "preview resumed");
}

const browser = await chromium.launch();
const failures = [];
try {
  for (const [language, messages] of Object.entries({ ru, en })) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      page.setDefaultTimeout(5000);
      await page.addInitScript((lang) => localStorage.setItem("luma.language.v1", lang), language);
      const mock = await mockSocket(page);
      await page.goto(url.href);
      const nav = (key) => page.locator(".main-nav button")
        .filter({ has: page.getByText(messages[`nav.${key}`], { exact: true }) });
      const dock = page.locator(".inspector-dock.side");
      const fixture = page.locator('[data-fixture="9"]');
      await fixture.waitFor();
      const checks = {
        "pinned scenes": async () => {
          await dock.locator(".dock-pin-btn").click();
          const before = await measure(page, { "pinned scenes": dock.locator(".hall-scenes-panel.side") });
          await fixture.click();
          await page.locator('[data-fixture="9"].selected').waitFor();
          await assertStationary(before, "fixture selected");
        },
        "header states": () => checkHeader(page, mock, nav, messages),
        "plan save error": () => checkLayout(page, mock, nav, messages),
        "chaser split": () => checkChaser(page, nav, messages),
      };
      for (const [label, check] of Object.entries(checks)) {
        try {
          await check();
          console.log(`PASS ${language}: ${label}`);
        } catch (error) {
          failures.push(new Error(`${language}: ${label}`, { cause: error }));
        }
      }
    } finally {
      await page.close();
    }
  }
  if (failures.length) throw new AggregateError(failures, "Stable target checks failed");
} finally {
  await browser.close();
}
