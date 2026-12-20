import assert from "node:assert/strict";
import { test } from "node:test";
import {
  chainClock,
  exchangeBudget,
  type ChainLegs,
} from "../../src/lib/server/booklets/exchange-v2";

test("the chain's time budget is judged across the levels of one call (K11 review F2)", () => {
  assert.equal(exchangeBudget.ms, 7000);
  let clock = 0;
  const now = () => clock;
  const legs: ChainLegs = { longest: 0, lastStart: null, stop: false };
  // Level 1: three chain starts 2 s apart.
  const first = chainClock(0, legs, now);
  for (const at of [0, 2000, 4000]) {
    clock = at;
    first.leg();
    assert.equal(first.over(), false, String(at));
  }
  assert.equal(legs.longest, 2000);
  // Level 2 begins at 5.5 s: its first start counts the leg from the last one, and the
  // 2 s estimate the first level measured says the next start would end past 7 s.
  clock = 5500;
  const second = chainClock(0, legs, now);
  second.leg();
  assert.equal(legs.longest, 2000);
  assert.equal(second.over(), true);
  // A level that began from nothing (as before the fix) would have started it.
  const fresh = chainClock(
    0,
    { longest: 0, lastStart: null, stop: false },
    now,
  );
  fresh.leg();
  assert.equal(fresh.over(), false);
});

test("a rerun of a level measures its legs from where the level began (K11 review)", () => {
  let clock = 0;
  const now = () => clock;
  const legs: ChainLegs = { longest: 0, lastStart: null, stop: false };
  // The exchange keeps a copy of the legs at level entry and restores it before each attempt.
  const atEntry = { ...legs };
  const attempt = (start: number) => {
    Object.assign(legs, atEntry);
    const level = chainClock(0, legs, now);
    clock = start;
    level.leg();
    clock = start + 3000;
    level.leg();
  };
  attempt(0);
  assert.equal(legs.longest, 3000);
  // An aborted attempt that ran 6 s later is rerun: without the restore its last start
  // would count a 6 s leg that never ran.
  attempt(9000);
  assert.equal(legs.longest, 3000);
  const unrestored: ChainLegs = { ...legs, lastStart: 3000, longest: 3000 };
  const rerun = chainClock(0, unrestored, now);
  clock = 12000;
  rerun.leg();
  assert.equal(unrestored.longest, 9000);
});
