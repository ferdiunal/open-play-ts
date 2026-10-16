import test from "node:test";
import assert from "node:assert/strict";
import { startTrackedResources } from "./generic-browser-startup-cleanup.mjs";

test("tracked startup closes the first resource when the second startup fails", async () => {
  const resources = [];
  const closed = [];

  await assert.rejects(
    startTrackedResources(
      async (label) => {
        if (label === "B") throw new Error("second resource failed");
        return { label, close: async () => { closed.push(label); } };
      },
      ["A", "B"],
      resources,
      (resource) => resource.close(),
    ),
    /second resource failed/,
  );

  assert.deepEqual(closed, ["A"]);
  assert.deepEqual(resources, []);
});
