import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowed,
  clampLength,
  lengthState,
  nearest,
  sameRange,
  snapEnd,
  snapStart,
  step,
} from "../src/lib/snap";

const limits = { min: 30, max: 120, grace: 5 };
const sentences = { starts: [0, 61, 95, 130], ends: [60, 94, 129, 200] };
const words = { starts: [0, 61, 61.4, 95], ends: [60, 61.3, 94, 129] };

test("nearest prefers values inside the window, else any, else the time itself", () => {
  assert.equal(nearest([1, 5, 9], 6), 5);
  assert.equal(nearest([1, 5, 9], 6, 7, 20), 9);
  assert.equal(nearest([1, 5, 9], 6, 30, 40), 5);
  assert.equal(nearest([], 6), 6);
});

test("step moves to the next or previous boundary, or stays", () => {
  assert.equal(step([1, 5, 9], 5, 1), 9);
  assert.equal(step([1, 5, 9], 5, -1), 1);
  assert.equal(step([1, 5, 9], 9, 1), 9);
  assert.equal(step([1, 5, 9], 1, -1), 1);
});

test("a handle may move only as far as the length rule allows", () => {
  const range = { start: 100, end: 160 };
  assert.deepEqual(allowed(range, limits, "end"), [129.5, 225.5]);
  assert.deepEqual(allowed(range, limits, "start"), [34.5, 130.5]);
  assert.deepEqual(clampLength(range, limits, "end", 110), {
    start: 100,
    end: 129.5,
  });
  assert.deepEqual(clampLength(range, limits, "start", 0), {
    start: 34.5,
    end: 160,
  });
});

test("handles snap to sentences, or to words in word mode", () => {
  const range = { start: 61, end: 129 };
  const mode = "sentence" as const;
  assert.equal(snapStart(61.3, range, limits, mode, sentences, words), 61);
  assert.equal(snapStart(61.3, range, limits, "word", sentences, words), 61.4);
  assert.equal(snapEnd(100, range, limits, mode, sentences, words), 94);
  // 60 would leave a 29 s clip: the nearest end that keeps 30 s wins.
  assert.equal(
    snapEnd(59, { start: 31, end: 94 }, limits, mode, sentences, words),
    94,
  );
});

test("lengthState names a clip that is too short, too long or at a limit", () => {
  assert.equal(lengthState(29, limits), "short");
  assert.equal(lengthState(30, limits), "limit");
  assert.equal(lengthState(60, limits), "ok");
  assert.equal(lengthState(125, limits), "limit");
  assert.equal(lengthState(126, limits), "long");
});

test("ranges within 50 ms count as the same", () => {
  assert.ok(sameRange({ start: 1, end: 2 }, { start: 1.04, end: 1.96 }));
  assert.ok(!sameRange({ start: 1, end: 2 }, { start: 1.06, end: 2 }));
});
