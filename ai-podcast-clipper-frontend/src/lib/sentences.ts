import fsp from "node:fs/promises";
import path from "node:path";
import type { ClipRange } from "./job-types";
import { jobDir } from "./paths";

/**
 * The light editor's sentences: the transcript (transcript.json) grouped the way the
 * ranking cuts it, so a clip moved "by whole sentences" lands on the same boundaries the
 * runner uses. Lines mirror backend moments.build_lines (a line ends on a sentence end, a
 * pause over 0.8 s, 30 words or 15 s); a sentence is the lines from one sentence start to
 * the next (a line after a sentence end or a pause of 1.5 s or more). The runner matches the
 * chosen start and end to its own lines again and pads them (editor.py), so a small
 * difference here can't cut a word. Server only.
 */

/** The ranking's clip rule (backend moments.py defaults: CLIP_MIN/MAX/GRACE_SECONDS). */
export const CLIP_LIMITS = { min: 30, max: 120, grace: 5 } as const;

const SENTENCE_END = /[.!?…]['")\]]*$/;
const MAX_GAP_S = 0.8;
const MAX_WORDS = 30;
const MAX_LINE_S = 15;
const NEW_THOUGHT_PAUSE_S = 1.5;
/** An unpunctuated stretch is split into "sentences" of at most this long. */
const MAX_SENTENCE_S = 30;
/** Sentences sent around the clip, before and after (more than the list shows at first). */
const AROUND_S = 180;

/** A transcript word; `i` is its position in transcript.json (how a caption fix names it). */
type Word = { word: string; start: number; end: number; i: number };
type Line = {
  start: number;
  end: number;
  text: string;
  endsSentence: boolean;
  startsSentence: boolean;
};
export type Sentence = { start: number; end: number; text: string };

const round2 = (x: number) => Math.round(x * 100) / 100;

function cleanWords(raw: unknown): Word[] {
  if (!Array.isArray(raw)) return [];
  const words: Word[] = [];
  raw.forEach((item: unknown, i) => {
    if (!item || typeof item !== "object") return;
    const w = item as Record<string, unknown>;
    const text = typeof w.word === "string" ? w.word.trim() : "";
    const start = Number(w.start);
    const end = Number(w.end);
    if (!text || w.start == null || w.end == null) return;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return;
    words.push({ word: text, start, end, i });
  });
  return words;
}

export function buildLines(words: Word[]): Line[] {
  const lines: Omit<Line, "startsSentence">[] = [];
  let current: Word[] = [];
  const flush = () => {
    if (!current.length) return;
    const last = current[current.length - 1]!;
    lines.push({
      start: round2(current[0]!.start),
      end: round2(last.end),
      text: current.map((w) => w.word).join(" "),
      endsSentence: SENTENCE_END.test(last.word),
    });
    current = [];
  };
  for (const word of words) {
    const first = current[0];
    const prev = current[current.length - 1];
    if (
      first &&
      prev &&
      (word.start - prev.end > MAX_GAP_S ||
        current.length >= MAX_WORDS ||
        word.end - first.start > MAX_LINE_S)
    )
      flush();
    current.push(word);
    if (SENTENCE_END.test(word.word)) flush();
  }
  flush();
  return lines.map((line, i) => ({
    ...line,
    startsSentence:
      i === 0 ||
      lines[i - 1]!.endsSentence ||
      line.start - lines[i - 1]!.end >= NEW_THOUGHT_PAUSE_S,
  }));
}

/**
 * Lines grouped into sentences. A sentence also starts where the clip starts and right
 * after it ends, so the clip itself is always a whole number of sentences.
 */
export function sentencesOf(lines: Line[], clip: ClipRange): Sentence[] {
  const first = lines.findIndex((l) => l.start >= clip.start - 0.01);
  let last = -1;
  lines.forEach((l, i) => {
    if (l.end <= clip.end + 0.01) last = i;
  });
  const out: Sentence[] = [];
  let group: Line[] = [];
  const close = () => {
    if (!group.length) return;
    out.push({
      start: group[0]!.start,
      end: group[group.length - 1]!.end,
      text: group.map((l) => l.text).join(" "),
    });
    group = [];
  };
  lines.forEach((line, i) => {
    const tooLong =
      group.length > 0 && line.end - group[0]!.start > MAX_SENTENCE_S;
    if (line.startsSentence || i === first || i === last + 1 || tooLong)
      close();
    group.push(line);
  });
  close();
  return out;
}

/** A word of the window: `i` addresses it in transcript.json (caption fixes). */
export type EditorWord = {
  i: number;
  start: number;
  end: number;
  text: string;
};

export type ClipSentences = {
  sentences: Sentence[];
  /** The words from the first sentence's start to the last one's end. */
  words: EditorWord[];
  /** The span `sentences` cover. */
  window: ClipRange;
  /**
   * The clip's range without its padding: where its first word starts and its last word
   * ends (what the editor's handles and a draft's start and end mean).
   */
  range: ClipRange;
};

/**
 * The sentences around a clip (AROUND_S before and after) and their words, with the clip's
 * own range unpadded. `clip` is the range as rendered (padded, see editor.py).
 */
export function clipSentences(
  raw: unknown,
  clip: ClipRange,
): ClipSentences | null {
  const all = cleanWords(raw);
  const lines = buildLines(all);
  if (!lines.length) return null;
  const sentences = sentencesOf(lines, clip).filter(
    (s) => s.end >= clip.start - AROUND_S && s.start <= clip.end + AROUND_S,
  );
  const inside = all.filter(
    (w) => w.start >= clip.start - 0.01 && w.end <= clip.end + 0.01,
  );
  if (!sentences.length || !inside.length) return null;
  const window = {
    start: sentences[0]!.start,
    end: sentences[sentences.length - 1]!.end,
  };
  const words = all
    .filter((w) => w.end >= window.start - 0.01 && w.start <= window.end + 0.01)
    .map((w) => ({ i: w.i, start: w.start, end: w.end, text: w.word }));
  return {
    sentences,
    words,
    window,
    range: { start: inside[0]!.start, end: inside[inside.length - 1]!.end },
  };
}

/** The job's transcript words (transcript.json), or null when there is none. */
export async function readTranscript(jobId: string): Promise<unknown> {
  try {
    return JSON.parse(
      await fsp.readFile(path.join(jobDir(jobId), "transcript.json"), "utf-8"),
    ) as unknown;
  } catch {
    return null;
  }
}
