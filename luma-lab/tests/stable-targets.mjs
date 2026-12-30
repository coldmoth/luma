import assert from "node:assert/strict";
import { chromium } from "playwright";

const url = new URL(process.env.LUMA_URL || "http://127.0.0.1:5178");
assert.equal(url.hostname, "127.0.0.1");
const browser = await chromium.launch();
try {
  for (const language of ["ru", "en"]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.addInitScript((lang) => localStorage.setItem("luma.language.v1", lang), language);
    await page.goto(url.href);
    await page.locator('[data-fixture="9"]').waitFor();
    const dock = page.locator('.inspector-dock.side');
    await dock.locator('.hall-scenes-panel.side').waitFor();
    await dock.locator('.dock-pin-btn').click();
    const target = dock.locator('.hall-scenes-panel.side');
    const before = await target.boundingBox();
    const point = { x: before.x + before.width / 2, y: before.y + 12 };
    const hitBefore = await page.evaluate(({x,y}) => document.elementFromPoint(x,y)?.closest('.hall-scenes-panel') !== null, point);
    await page.locator('[data-fixture="9"]').click();
    await page.waitForFunction(async () => (await import('/src/client.mjs')).bridge.state.selected.includes(9));
    const after = await target.boundingBox();
    for (const key of ['x', 'y', 'width', 'height']) assert(Math.abs(before[key] - after[key]) <= 0.5, `${language} ${key}: ${before[key]} -> ${after[key]}`);
    const hitAfter = await page.evaluate(({x,y}) => document.elementFromPoint(x,y)?.closest('.hall-scenes-panel') !== null, point);
    assert(hitBefore && hitAfter, `${language}: target lost hit point`);
    await page.close();
    console.log(`${language}: pinned scenes remain stationary after fixture selection`);
  }
} finally { await browser.close(); }
