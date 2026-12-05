import assert from "node:assert/strict";
import { test } from "node:test";
import type { Job } from "../src/lib/job-types";
import {
  clipLength,
  currentStage,
  duration,
  failureSentence,
  plural,
  stepTime,
  timecode,
  tokenCount,
} from "../src/lib/format";

test("times read the way the app shows them", () => {
  assert.equal(timecode(3725.9), "1:02:05");
  assert.equal(timecode(65), "1:05");
  assert.equal(clipLength(59.6), "1:00");
  assert.equal(clipLength(42.2), "42 s");
  assert.equal(duration(0.2), "1 s");
  assert.equal(duration(3900), "1 h 5 min");
  assert.equal(stepTime(401), "6 min 41 s");
  assert.equal(stepTime(1200), "20 min");
  assert.equal(plural(1, "clip"), "1 clip");
  assert.equal(plural(5, "clip"), "5 clips");
  assert.equal(tokenCount(950), "950");
  assert.equal(tokenCount(34_400), "34k");
  assert.equal(tokenCount(1_200_000), "1.2M");
});

test("a job's stage comes from its progress, else its status", () => {
  const youtube = { source: "youtube" } as const;
  assert.equal(
    currentStage({
      ...youtube,
      status: "processing",
      progress: { stage: "ranking" },
    }),
    "ranking",
  );
  assert.equal(
    currentStage({ ...youtube, status: "processing" }),
    "transcribing",
  );
  assert.equal(
    currentStage({ ...youtube, status: "downloading" }),
    "downloading",
  );
});

test("failures read as plain sentences", () => {
  const job = (fields: Partial<Job>) =>
    ({ status: "failed", ...fields }) as Job;
  assert.match(
    failureSentence(job({ error: "Sign in to confirm you’re not a bot" })),
    /isn't a bot/,
  );
  assert.equal(
    failureSentence(
      job({ failedStage: "rendering", error: "both clips failed" }),
    ),
    "Rendering the clips failed.",
  );
  assert.match(
    failureSentence(job({ cancelledAt: "2026-12-05T10:00:00Z" })),
    /cancelled/,
  );
});
