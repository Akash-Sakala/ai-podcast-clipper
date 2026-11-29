"""The hook headline: written with the post text (moments.clean_headline), sent to the renderers
unless Settings turns it off (phases.with_headlines), drawn over a clip's first seconds
(render.headline_lines, render.add_headline)."""

import json

import pysubs2
import pytest

import moments
import phases
import render
import settings

# --------------------------------------------------------------------------- #
# Written with the post text
# --------------------------------------------------------------------------- #

@pytest.mark.parametrize("raw, clean", [
    ("No code. A $5M app.", "No code. A $5M app"),
    ('"The demo he refused to watch"', "The demo he refused to watch"),
    ("Why did Thiel say no? \U0001F914 #startups", "Why did Thiel say no?"),
    ("  The   layoff   that   saved   us  ", "The layoff that saved us"),
    ("A headline that goes on and on far past the forty character limit", "A headline that goes on and on far past"),
    ("Hi", ""),
    (None, ""),
])
def test_clean_headline(raw, clean):
    assert moments.clean_headline(raw) == clean
    assert len(moments.clean_headline(raw)) <= moments.POST_HEADLINE_MAX


def test_post_text_keeps_the_headline():
    post = moments.clean_post({"title": "How a CFO built a 5M business", "caption": "Watch.", "hashtags": ["ai"],
                               "headline": "No code. A $5M app."})
    assert post["headline"] == "No code. A $5M app"
    no_headline = moments.clean_post({"title": "T", "caption": "C", "hashtags": [], "headline": "  "})
    assert "headline" not in no_headline


def test_the_prompt_asks_for_it():
    system = moments._load_prompt("post_text.md", title_max=100, caption_max=300, hashtags_min=3, hashtags_max=5,
                                  headline_max=moments.POST_HEADLINE_MAX)
    assert "`headline`" in system and "at most 40 characters" in system and "{" not in system
    assert "headline" in moments._post_schema().model_fields


def test_write_post_text_sets_the_headline():
    chosen = [{"start": 0.0, "end": 40.0, "title": "t", "reason": "r"}]
    words = [{"word": "Hello.", "start": 1.0, "end": 1.5}]

    def generate(client, model, system, user, schema, report=None, log=print):
        return [{"id": 0, "title": "A title", "caption": "A caption.", "hashtags": ["ai"],
                 "headline": "The layoff that saved us"}]

    assert moments.write_post_text(chosen, words, None, "m", generate=generate) == 1
    assert chosen[0]["post"]["headline"] == "The layoff that saved us"


# --------------------------------------------------------------------------- #
# Sent to the renderers
# --------------------------------------------------------------------------- #

def test_with_headlines_follows_the_setting(monkeypatch):
    clips = [{"start": 0, "end": 40, "post": {"title": "t", "headline": "The layoff that saved us"}},
             {"start": 50, "end": 90, "post": {"title": "t"}},
             {"start": 100, "end": 140}]
    monkeypatch.setattr(settings, "HOOK_HEADLINE", True)
    assert [m["headline"] for m in phases.with_headlines(clips)] == ["The layoff that saved us", None, None]
    assert "headline" not in clips[0]                       # moments.json keeps only the post text
    monkeypatch.setattr(settings, "HOOK_HEADLINE", False)
    assert [m["headline"] for m in phases.with_headlines(clips)] == [None, None, None]


def test_the_settings_page_switch(tmp_path, monkeypatch):
    monkeypatch.setattr(settings, "HOOK_HEADLINE", True)
    (tmp_path / "settings.json").write_text(json.dumps({"hookHeadline": False}))
    assert settings.apply_user_settings(tmp_path)["hookHeadline"] is False
    assert settings.HOOK_HEADLINE is False
    (tmp_path / "settings.json").write_text(json.dumps({"hookHeadline": "no"}))   # invalid: kept
    assert settings.apply_user_settings(tmp_path)["hookHeadline"] is False


# --------------------------------------------------------------------------- #
# Drawn over the first seconds
# --------------------------------------------------------------------------- #

def test_headline_lines():
    assert render.headline_lines("No code. A $5M app") == (["NO CODE. A $5M APP"], render.HEADLINE_FONT_SIZE)
    lines, size = render.headline_lines("The investor who refused to see the demo")
    assert lines in (["THE INVESTOR WHO", "REFUSED TO SEE THE DEMO"], ["THE INVESTOR WHO REFUSED", "TO SEE THE DEMO"])
    assert max(len(line) for line in lines) <= 24 and size >= render.HEADLINE_MIN_FONT_SIZE
    assert render.headline_lines("") == ([], 0)
    assert render.headline_lines(None) == ([], 0)
    _, small = render.headline_lines("Supercalifragilisticexpialidociousnessly")
    assert render.HEADLINE_MIN_FONT_SIZE <= small < render.HEADLINE_FONT_SIZE


def test_subtitles_carry_the_headline_for_three_seconds(tmp_path):
    said = "We had to let go of people.".split()
    words = [{"word": w, "start": i * 0.4, "end": i * 0.4 + 0.35} for i, w in enumerate(said)]
    path = tmp_path / "subs.ass"
    render.write_subtitles(words, 0.0, 40.0, path, headline="The layoff that saved us")
    subs = pysubs2.load(str(path))
    hook = [e for e in subs.events if e.style == "Hook"]
    assert len(hook) == 1
    assert hook[0].start == 0 and hook[0].end == 3300
    assert hook[0].text == r"{\fad(0,300)}THE LAYOFF\NTHAT SAVED US"         # 24 characters: two lines
    style = subs.styles["Hook"]
    assert style.borderstyle == 3 and style.fontname == "Anton" and style.alignment == pysubs2.Alignment.BOTTOM_CENTER
    assert (style.primarycolor.r, style.outlinecolor.r) == (0, 255)
    # The headline sits above the captions.
    assert style.marginv > subs.styles["Default"].marginv + 100
    assert [e for e in subs.events if e.style == "Default"]        # captions unchanged


def test_two_lines_and_no_headline(tmp_path):
    path = tmp_path / "subs.ass"
    render.write_subtitles([], 0.0, 40.0, path, headline="The investor who refused to see the demo")
    assert r"\N" in [e for e in pysubs2.load(str(path)).events if e.style == "Hook"][0].text
    render.write_subtitles([], 0.0, 40.0, path)
    assert not [e for e in pysubs2.load(str(path)).events if e.style == "Hook"]
    render.write_subtitles([], 0.0, 4.0, path, headline="Too short a clip")
    assert not [e for e in pysubs2.load(str(path)).events if e.style == "Hook"]


def test_the_end_card_subtitles_carry_it_too(tmp_path):
    path = tmp_path / "card.ass"
    render.write_subtitles([], 0.0, 40.0, path, lift_at=35.5, headline="The layoff that saved us")
    assert [e for e in pysubs2.load(str(path)).events if e.style == "Hook"]


def test_braces_cannot_inject_ass_tags(tmp_path):
    path = tmp_path / "subs.ass"
    render.write_subtitles([], 0.0, 40.0, path, headline=r"Big {\fs300} claim")
    text = [e for e in pysubs2.load(str(path)).events if e.style == "Hook"][0].text
    assert r"{\fs300}" not in text and "BIG" in text
