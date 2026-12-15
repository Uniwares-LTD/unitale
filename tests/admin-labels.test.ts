import assert from "node:assert/strict";
import { test } from "node:test";
import {
  adminStateLabel,
  adminFieldHelp,
  adminFieldLabel,
  adminFieldRange,
  adminFieldUnit,
  formatAdminNumber,
} from "../src/lib/admin-labels";

test("English administrative labels retain unknown identifiers as inert text", () => {
  assert.equal(adminStateLabel("admin"), "Administrator");
  assert.equal(adminFieldLabel("appName"), "App name");
  assert.equal(formatAdminNumber(12345), "12,345");
  assert.equal(adminStateLabel(null), "—");
  for (const value of ["constructor", "__proto__", "custom-provider-state"]) {
    assert.equal(adminStateLabel(value), value);
    assert.equal(adminFieldLabel(value), value);
  }
});

test("size settings are typed in KB or MB and stored as whole bytes", () => {
  assert.equal(20 * adminFieldUnit("uploadBytes")!.factor!, 20 * 1024 * 1024);
  assert.equal(31744 / adminFieldUnit("toolResultBytes")!.factor!, 31);
  assert.equal(adminFieldUnit("timeoutMs")!.factor, undefined);
  for (const name of ["constructor", "__proto__", "imagePixels"]) {
    assert.equal(adminFieldUnit(name), undefined);
  }
  assert.equal(adminFieldHelp("constructor"), undefined);
  assert.match(adminFieldHelp("cleanupDays")!, /Nothing is removed/);
});

test("number ranges match the settings contract in stored units", () => {
  assert.deepEqual(adminFieldRange("uploadBytes"), {
    min: 1024,
    max: 20 * 1024 * 1024,
  });
  assert.equal(adminFieldRange("credits"), undefined);
  assert.equal(adminFieldRange("constructor"), undefined);
});
