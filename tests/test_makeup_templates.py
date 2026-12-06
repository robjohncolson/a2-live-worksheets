"""Deterministic templates: same inputs -> byte-identical text; 2-1 matches Gradebook's drafts."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "tests"))
import grading_rules as gr  # noqa: E402
import makeup_templates as tpl  # noqa: E402
from makeup_fixtures import CATALOG, PICKS  # noqa: E402

RULES = gr.load_rules()

# Gradebook's approved 2-1 C draft (teacher content), the reference format for multi-skill quizzes, in the
# attribute order Schoology stores (target before rel), so live text can be compared byte for byte.
LIVE_2_1_C = (
    '<p dir="ltr">2-1 Lesson Quiz: Vertex Form, taken Tue 11/17. Raise your grade: your make-up score is the average of your SmartScores on these 3 skills, out of 60, up to 100%. For example, an average of 45 is 75%. A skill you haven\'t practiced counts as 0. It replaces your quiz score only if it\'s higher. Missed it? See Mr. Colson to make it up.</p>\n'
    '<p dir="ltr"><strong>Raise your grade on IXL:</strong></p>\n'
    '<ul>\n'
    '<li><a href="https://www.ixl.com/math/algebra-2/transformations-of-quadratic-functions" target="_blank" rel="noreferrer noopener">IXL KQL: Transformations of quadratic functions</a></li>\n'
    '<li><a href="https://www.ixl.com/math/algebra-2/write-a-quadratic-function-in-vertex-form-from-its-vertex-and-another-point" target="_blank" rel="noreferrer noopener">IXL URV: Write a quadratic function in vertex form from its vertex and another point</a></li>\n'
    '<li><a href="https://www.ixl.com/math/algebra-2/characteristics-of-quadratic-functions-equations" target="_blank" rel="noreferrer noopener">IXL L8C: Characteristics of quadratic functions: equations</a></li>\n'
    '</ul>'
)


def _real_catalog():
    import schoology_sync_lib as lib
    return lib.load_ixl_skill_catalog(str(ROOT))


def test_2_1_renders_live_wording_byte_for_byte():
    pick = gr.load_quiz_makeup()["2-1"]
    assert tpl.render_quiz_description("2-1", pick, _real_catalog(), "C") == LIVE_2_1_C


def test_2_1_g_has_page_link_and_page_mirrors_block():
    pick = gr.load_quiz_makeup()["2-1"]
    cat = _real_catalog()
    g = tpl.render_quiz_description("2-1", pick, cat, "G")
    page = tpl.render_makeup_page_body("2-1", pick, cat, "G")
    assert g.startswith(page)
    assert g[len(page):] == ('\n<p dir="ltr"><strong>Make-up Page:</strong> <a href="https://lynnschools.schoology.com/page/8672713249" '
                             'target="_blank" rel="noreferrer noopener">Make-up: 2-1 Lesson Quiz (Nov 19)</a></p>')


def test_same_inputs_byte_identical_across_sections():
    # With the same date the three sections must be byte-identical (no free-form text).
    outs = {sec: tpl.render_quiz_description("9-2", PICKS["9-2"], CATALOG, sec, taken_override="Mon 12/7")
            for sec in "CDG"}
    assert len(set(outs.values())) == 1
    a = tpl.render_quiz_description("9-1", PICKS["9-1"], CATALOG, "C")
    b = tpl.render_quiz_description("9-1", PICKS["9-1"], CATALOG, "C")
    assert a == b
    # Only the taken date (first line) differs between C and D.
    c_lines = tpl.render_quiz_description("9-1", PICKS["9-1"], CATALOG, "C").splitlines()
    d_lines = tpl.render_quiz_description("9-1", PICKS["9-1"], CATALOG, "D").splitlines()
    assert c_lines[1:] == d_lines[1:] and c_lines[0] != d_lines[0]


def test_single_skill_format_inline_link():
    out = tpl.render_quiz_description("9-2", PICKS["9-2"], CATALOG, "C")
    assert "your make-up score is your SmartScore on IXL DDD (Fake skill ddd), out of 60, up to 100%" in out
    assert "<ul>" not in out
    assert out.splitlines()[1].startswith('<p dir="ltr"><strong>Raise your grade on IXL:</strong> <a href=')


def test_averaged_rule_wording_in_templates():
    out = tpl.render_quiz_description("9-1", PICKS["9-1"], CATALOG, "C")
    assert "average of your SmartScores on these 3 skills, out of 60, up to 100%" in out
    assert "A skill you haven't practiced counts as 0" in out
    assert "only if it's higher" in out
    assert "becomes 100%" not in out


def test_taken_label():
    assert tpl.taken_label("2026-11-17") == "Tue 11/17"
    assert tpl.taken_label("2026-11-19") == "Thu 11/19"


def test_legacy_suffix_and_jam_title():
    assert tpl.legacy_title_suffix(["S9G"], RULES) == " \u2014 Make-up: IXL S9G SS 60"
    assert tpl.legacy_title_suffix(["M7Q", "9JN"], RULES) == " \u2014 Make-up: IXL M7Q, 9JN SS 60"
    assert tpl.render_group_jam_title("AAA", CATALOG, "12/09") == "IXL Group Jam AAA: Fake skill aaa (12/09)"
    assert tpl.render_group_jam_title("AAA", CATALOG, "12/01", legacy=True, rules_doc=RULES).endswith("Make-up: IXL AAA SS 60")


def test_canonical_diff_ignores_markup_but_not_text():
    a = '<p dir="ltr">Hello <strong>there</strong></p>\n<ul><li><a href="u">x</a></li></ul>'
    b = '<p>Hello   there</p><ul>\n<li><a target="_blank" href="u">x</a></li></ul>'
    assert tpl.diff_lines(a, b) == []
    d = tpl.diff_lines(a, '<p>Hello world</p><ul><li><a href="u">x</a></li></ul>')
    assert d == ["-Hello there", "+Hello world"]
