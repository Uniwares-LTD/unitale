import assert from "node:assert/strict";
import test from "node:test";
import sections from "../messages/client-sections.json";

// Mirrors clientMessages(): the first route whose pattern matches wins.
const pattern = (route: string) =>
  new RegExp("^" + route.replace(/\[[^\]]+\]/g, "[^/]+") + "/?$");

test("every page gets its own client message section, static before dynamic", () => {
  for (const { route } of sections.routes) {
    const sample = route.replace(/\[[^\]]+\]/g, "sample");
    const first = sections.routes.find((row) =>
      pattern(row.route).test(sample),
    );
    assert.equal(first?.route, route);
  }
});
