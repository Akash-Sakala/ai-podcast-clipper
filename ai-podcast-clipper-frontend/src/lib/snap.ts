import type { ClipRange, SnapMode } from "./job-types";

/**
 * The light editor's snapping rules, pure (no frontend test runner: keep them small and
 * check them by hand in the browser). A clip starts where a sentence (or, in word mode, a
 * word) starts and ends where one ends; the runner pads it again (editor.py).
 */

/** Where things start and end, each list sorted ascending. */
export type Boundaries = { starts: number[]; ends: number[] };

/** The clip's length rule in seconds (CLIP_LIMITS: 30 s to 2:00, plus 5 s grace). */
export type Limits = { min: number; max: number; grace: number };

/** Allowed slack around the length rule, as the runner allows it (editor._check_length). */
export const LIMIT_SLACK_S = 0.5;

/**
 * The value of `sorted` nearest `t`, only among values in [lo, hi] when any are there.
 * @example nearest([1, 5, 9], 6) === 5
 * @example nearest([1, 5, 9], 6, 7, 20) === 9
 * @example nearest([], 6) === 6
 */
export function nearest(
  sorted: number[],
  t: number,
  lo = -Infinity,
  hi = Infinity,
): number {
  let best: number | null = null;
  for (const value of sorted) {
    if (value < lo || value > hi) continue;
    if (best === null || Math.abs(value - t) < Math.abs(best - t)) best = value;
  }
  if (best !== null) return best;
  return sorted.length ? nearest(sorted, t) : t;
}

/**
 * The next boundary after `t` (dir 1) or before it (dir -1), or `t` when there is none.
 * @example step([1, 5, 9], 5, 1) === 9
 * @example step([1, 5, 9], 5, -1) === 1
 */
export function step(sorted: number[], t: number, dir: 1 | -1) {
  if (dir > 0) return sorted.find((v) => v > t + 0.01) ?? t;
  for (let i = sorted.length - 1; i >= 0; i--)
    if (sorted[i]! < t - 0.01) return sorted[i]!;
  return t;
}

/** The boundaries a handle snaps to in a mode. */
export function boundariesFor(
  mode: SnapMode,
  sentences: Boundaries,
  words: Boundaries,
) {
  return mode === "word" ? words : sentences;
}

/**
 * Where the start (or end) handle may go so the clip keeps its length rule: the other
 * end stays put.
 * @example allowed({start: 100, end: 160}, {min: 30, max: 120, grace: 5}, "end")
 *          // [129.5, 225.5]
 */
export function allowed(
  range: ClipRange,
  limits: Limits,
  edge: "start" | "end",
): [number, number] {
  const shortest = limits.min - LIMIT_SLACK_S;
  const longest = limits.max + limits.grace + LIMIT_SLACK_S;
  return edge === "start"
    ? [range.end - longest, range.end - shortest]
    : [range.start + shortest, range.start + longest];
}

/**
 * `range` with one edge moved to `t`, kept within the length rule (the other edge stays).
 * @example clampLength({start: 100, end: 160}, {min: 30, max: 120, grace: 5}, "end", 110)
 *          // {start: 100, end: 129.5}
 */
export function clampLength(
  range: ClipRange,
  limits: Limits,
  edge: "start" | "end",
  t: number,
): ClipRange {
  const [lo, hi] = allowed(range, limits, edge);
  const at = Math.min(Math.max(t, lo), hi);
  return edge === "start" ? { ...range, start: at } : { ...range, end: at };
}

/**
 * The start snapped: the nearest sentence (or word) start that keeps the length rule.
 * @example snapStart(61.3, {start: 61, end: 120}, limits, "sentence", sentences, words)
 */
export function snapStart(
  t: number,
  range: ClipRange,
  limits: Limits,
  mode: SnapMode,
  sentences: Boundaries,
  words: Boundaries,
) {
  const [lo, hi] = allowed(range, limits, "start");
  return nearest(boundariesFor(mode, sentences, words).starts, t, lo, hi);
}

/** The end snapped: the nearest sentence (or word) end that keeps the length rule. */
export function snapEnd(
  t: number,
  range: ClipRange,
  limits: Limits,
  mode: SnapMode,
  sentences: Boundaries,
  words: Boundaries,
) {
  const [lo, hi] = allowed(range, limits, "end");
  return nearest(boundariesFor(mode, sentences, words).ends, t, lo, hi);
}

/** Whether a clip of this length breaks the rule (too short, too long), or neither. */
export function lengthState(length: number, limits: Limits) {
  if (length < limits.min - LIMIT_SLACK_S) return "short" as const;
  if (length > limits.max + limits.grace + LIMIT_SLACK_S)
    return "long" as const;
  if (
    length <= limits.min + LIMIT_SLACK_S ||
    length >= limits.max + limits.grace - LIMIT_SLACK_S
  )
    return "limit" as const;
  return "ok" as const;
}

/** Two times this close are the same boundary. */
export const sameTime = (a: number, b: number) => Math.abs(a - b) < 0.05;

export const sameRange = (a: ClipRange, b: ClipRange) =>
  sameTime(a.start, b.start) && sameTime(a.end, b.end);
