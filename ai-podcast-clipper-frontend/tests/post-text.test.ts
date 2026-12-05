import assert from "node:assert/strict";
import { test } from "node:test";
import {
  REELS_FOLD,
  applyPostChange,
  cleanHashtags,
  defaultCredit,
  postBody,
  reelsFold,
} from "../src/lib/post-text";

test("hashtags are cleaned, one word each, without repeats", () => {
  assert.deepEqual(cleanHashtags("#AI, ai  #deep-work Money"), [
    "#AI",
    "#deepwork",
    "#Money",
  ]);
  assert.deepEqual(cleanHashtags(["#a", "b", "", "#"]), ["#a", "#b"]);
  assert.equal(
    cleanHashtags(Array.from({ length: 40 }, (_, i) => `t${i}`)).length,
    30,
  );
});

test("the Reels fold sits at a word end near 125 characters, or at the first line break", () => {
  const short = "A hook that fits.";
  assert.equal(reelsFold(short), null);
  assert.equal(reelsFold("First line\nSecond line"), 10);
  const long = `${"word ".repeat(40)}end`;
  const fold = reelsFold(long)!;
  assert.ok(fold <= REELS_FOLD && fold > REELS_FOLD - 25);
  assert.equal(long[fold], " ");
  assert.equal(reelsFold(`${"x".repeat(REELS_FOLD)}   `), null);
});

test("the post body is caption, credit and hashtags, a blank line apart", () => {
  const draft = { title: "T", caption: " Hook. ", credit: "", hashtags: "a b" };
  assert.equal(postBody(draft), "Hook.\n\n#a #b");
  assert.equal(
    defaultCredit({
      youtubeUrl: "https://youtu.be/x",
      meta: { channel: "Show" },
    }),
    "Clip from Show, full episode: https://youtu.be/x",
  );
});

test("a change is trimmed to the limits and a platform keeps its first posted date", () => {
  const first = new Date("2026-12-05T10:00:00Z");
  const posted = applyPostChange(null, { posted: { reels: true } }, first);
  assert.equal(posted?.posted?.reels, first.toISOString());
  const again = applyPostChange(
    posted,
    { posted: { reels: true } },
    new Date(),
  );
  assert.equal(again?.posted?.reels, first.toISOString());
  assert.equal(
    applyPostChange(again, { posted: { reels: false } })?.posted?.reels,
    null,
  );
  const titled = applyPostChange(null, { title: `  ${"t".repeat(150)}\n` });
  assert.equal(titled?.title?.length, 100);
  assert.equal(titled?.edited, true);
  assert.equal(applyPostChange(null, "nonsense"), null);
});
