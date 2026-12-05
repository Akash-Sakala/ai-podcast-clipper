import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildLines, sentencesOf } from "../src/lib/sentences";

type Fixture = {
  words: { word: string; start: number; end: number }[];
  lines: {
    start: number;
    end: number;
    text: string;
    ends_sentence: boolean;
    starts_sentence: boolean;
  }[];
};

// Written by backend moments.build_lines (the backend's tests check it still matches), so
// a sentence edit lands on the same cut points the ranking uses.
const fixture = JSON.parse(
  readFileSync(
    new URL("./fixtures/build-lines.json", import.meta.url),
    "utf-8",
  ),
) as Fixture;
const lines = buildLines(fixture.words.map((w, i) => ({ ...w, i })));

test("lines match the backend's build_lines", () => {
  assert.deepEqual(
    lines,
    fixture.lines.map((l) => ({
      start: l.start,
      end: l.end,
      text: l.text,
      endsSentence: l.ends_sentence,
      startsSentence: l.starts_sentence,
    })),
  );
});

test("a clip is always a whole number of sentences", () => {
  const clip = { start: lines[2]!.start, end: lines[3]!.end };
  const sentences = sentencesOf(lines, clip);
  assert.ok(sentences.some((s) => s.start === clip.start));
  assert.ok(sentences.some((s) => s.end === clip.end));
  for (const s of sentences)
    assert.ok(
      s.end <= clip.start || s.start >= clip.start,
      "none crosses the start",
    );
});
