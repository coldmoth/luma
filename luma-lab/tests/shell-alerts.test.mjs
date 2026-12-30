import test from "node:test";
import assert from "node:assert/strict";
import { collectAlerts } from "../src/shell/alerts.mjs";

test("alerts retain their own actions, deduplicate by cause and object and sort by priority", () => {
  const first = () => 1, second = () => 2;
  const result = collectAlerts([null, { cause: "error", object: 1, priority: 1, action: first },
    { cause: "blackout", priority: 3, action: second }, { cause: "error", object: 1 },
    { cause: "error", object: 2, priority: 2 }]);
  assert.deepEqual(result.map((x) => x.key), ["blackout:", "error:2", "error:1"]);
  assert.equal(result[0].action, second);
  assert.equal(result[2].action, first);
});
