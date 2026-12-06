"""Make-up links lint (spec L1-L15). Fake data only; no network (URL checks are injected)."""
import json
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
sys.path.insert(0, str(ROOT / "tests"))
import grading_rules as gr  # noqa: E402
import makeup_links_lint as L  # noqa: E402
import makeup_templates as tpl  # noqa: E402
from makeup_fixtures import CATALOG, PICKS, clean_inventory, item, link, mutate  # noqa: E402

RULES = gr.load_rules()
NOW = datetime(2026, 12, 5, 21, 0, tzinfo=timezone.utc)


def run(inv, **kw):
    kw.setdefault("check_urls", False)
    return L.Lint(inventory=inv, rules=RULES, picks=PICKS, catalog=CATALOG, now=NOW, **kw).run()


def checks(rep, sev=None):
    return sorted({f["check"] for f in rep["findings"] if sev is None or f["severity"] == sev})


def test_clean_inventory_has_no_findings():
    rep = run(clean_inventory(tpl, RULES))
    assert rep["findings"] == [], rep["findings"]
    assert rep["ok"] and rep["blockingSections"] == []
    assert all(d["match"] for d in rep["templateDiffs"])


def test_g_style_page_link_only_is_l1_l3_l6():
    inv = clean_inventory(tpl, RULES)
    g_desc = '<p dir="ltr">9-1 Lesson Quiz. Make-up: <a href="https://lynnschools.schoology.com/page/900001">page</a></p>'
    inv = mutate(inv, "G", "9-1 Lesson Quiz", desc=g_desc)
    inv["pages"]["900001"]["links"] = []
    inv["pages"]["900001"]["body"] = "<p>See Mr. Colson.</p>"
    rep = run(inv)
    high = [(f["section"], f["check"]) for f in rep["findings"] if f["severity"] == "HIGH"]
    assert ("G", "L1") in high and ("ALL", "L3") in high and ("G", "L6") in high
    msg = next(f["message"] for f in rep["findings"] if f["check"] == "L1")
    assert "only a Make-up Page link" in msg
    assert rep["blockingSections"] == ["C", "D", "G"]  # L3 is cross-section, so it blocks every section


def test_c_style_six_links_is_l4_and_l2():
    inv = clean_inventory(tpl, RULES)
    six = "".join(link(c) for c in ("AAA", "BBB", "CCC", "DDD", "EEE", "FFF"))
    inv = mutate(inv, "C", "9-1 Lesson Quiz", desc=f"<p>SmartScore 60 Raise your grade on IXL all 3 {six}</p>")
    rep = run(inv)
    c_high = {f["check"] for f in rep["findings"] if f["severity"] == "HIGH" and f["section"] == "C"}
    assert {"L2", "L4"} <= c_high
    assert any(f["check"] == "L3" for f in rep["findings"])


def test_dead_url_is_l5_high_and_403_is_warn():
    inv = clean_inventory(tpl, RULES)
    dead = CATALOG["BBB"]["url"]
    shy = CATALOG["DDD"]["url"]
    calls = []

    def fetch(u):
        calls.append(u)
        return 404 if u == dead else 403 if u == shy else 200
    rep = run(inv, check_urls=True, fetch=fetch)
    l5 = {f["title"]: f["severity"] for f in rep["findings"] if f["check"] == "L5"}
    assert l5[dead] == "HIGH" and l5[shy] == "MED"
    assert calls.count(dead) == 2  # retried once
    assert rep["urlsChecked"] == len({CATALOG[c]["url"] for c in ("AAA", "BBB", "CCC", "DDD", "EEE")})


def test_unreachable_url_is_not_a_hard_fail():
    rep = run(clean_inventory(tpl, RULES), check_urls=True, fetch=lambda u: None)
    assert {f["severity"] for f in rep["findings"] if f["check"] == "L5"} == {"MED"}


def test_page_with_no_ixl_link_titled_makeup_is_l6():
    inv = clean_inventory(tpl, RULES)
    inv["pages"]["900777"] = {"title": "Make-up: Fake Jam (Dec 1)", "body": "<p>ask me</p>", "links": [], "sections": ["D"]}
    rep = run(inv)
    f = [x for x in rep["findings"] if x["check"] == "L6"]
    assert len(f) == 1 and f[0]["severity"] == "MED" and f[0]["section"] == "D"


def test_page_text_drift_from_template_is_reported():
    inv = clean_inventory(tpl, RULES)
    inv["pages"]["900001"]["body"] = inv["pages"]["900001"]["body"].replace("Missed it?", "Absent?")
    rep = run(inv)
    page_diffs = [d for d in rep["templateDiffs"] if d["kind"] == "makeup_page"]
    assert page_diffs and not page_diffs[0]["match"]
    assert any(line.startswith("+") and "Absent?" in line for line in page_diffs[0]["diff"])


def test_section_with_different_skill_set_is_l3_and_l2():
    inv = clean_inventory(tpl, RULES)
    other = dict(PICKS["9-1"], codes=["AAA", "BBB", "GGG"])
    inv = mutate(inv, "D", "9-1 Lesson Quiz", desc=tpl.render_quiz_description("9-1", other, CATALOG, "D"))
    rep = run(inv)
    assert ("D", "L2") in {(f["section"], f["check"]) for f in rep["findings"]}
    l3 = [f for f in rep["findings"] if f["check"] == "L3"]
    assert l3 and "D:" in l3[0]["message"]


def test_clean_single_skill_quiz_has_no_quiz_findings():
    rep = run(clean_inventory(tpl, RULES))
    assert not [f for f in rep["findings"] if f["title"] == "9-2 Lesson Quiz"]


def test_one_skill_equivalent_wording_is_not_flagged():
    """2-2's older one-skill form is equivalent for a single skill; L7 stays quiet. L14 still reports a missing pick."""
    inv = clean_inventory(tpl, RULES)
    d = (
        '<p dir="ltr">Full Edcite 9-9 quiz. Raise your grade: reach SmartScore 60 on IXL AAA '
        "(Fake skill aaa) and your quiz becomes 100%. A lower SmartScore counts as that score "
        "out of 60 (for example, 50 becomes 83%) if that is higher than your quiz.</p>"
        '<p dir="ltr"><strong>Raise your grade on IXL:</strong> ' + link("AAA") + "</p>"
    )
    inv["sections"]["C"]["999"] = item("9-9 Lesson Quiz", d)
    rep = run(inv)
    f99 = [f for f in rep["findings"] if f["title"] == "9-9 Lesson Quiz"]
    assert any(f["check"] == "L14" for f in f99)
    assert not any(f["check"] == "L7" for f in f99)


def test_missing_averaged_wording_is_flagged_when_a_pick_exists():
    inv = clean_inventory(tpl, RULES)
    d = tpl.render_quiz_description("9-1", PICKS["9-1"], CATALOG, "C").replace(
        "your make-up score is the average of your SmartScores on these 3 skills, out of 60, up to 100%.",
        "reach SmartScore 60 on all 3 IXL skills below and your quiz becomes 100%.",
    )
    # strip the rest of the averaged sentences too
    d = d.replace(" For example, an average of 45 is 75%. A skill you haven't practiced counts as 0. It replaces your quiz score only if it's higher.", "")
    rep = run(mutate(inv, "C", "9-1 Lesson Quiz", desc=d))
    assert any(f["check"] == "L7" and "averaged" in f["message"] for f in rep["findings"] if f["section"] == "C")


def test_due_date_diff_vs_ledger_is_l16():
    inv = clean_inventory(tpl, RULES)
    ledger = {"columns": {"C/1": {"section": "C", "kind": "quiz", "schoologyNid": "1001",
                                  "dueDate": "2026-11-01", "title": "9-1 Lesson Quiz"}}}
    # clean inventory 9-1 for C is nid 101 (from fixtures: 10{i}1 with i=0)
    rep = run(inv, ledger=ledger)
    assert any(f["check"] == "L16" and f["section"] == "C" for f in rep["findings"])


def test_missing_pick_is_l14_not_guessed():
    inv = clean_inventory(tpl, RULES)
    inv["sections"]["C"]["999"] = item("9-9 Lesson Quiz", "<p>" + link("AAA") + " SmartScore 60 Raise your grade on IXL</p>")
    rep = run(inv)
    assert any(f["check"] == "L14" and f["title"] == "9-9 Lesson Quiz" for f in rep["findings"])


def test_unknown_slug_l8_and_link_text_mismatch_l7():
    inv = clean_inventory(tpl, RULES)
    jam = '<p>SmartScore 60 <a href="https://www.ixl.com/math/algebra-2/not-a-real-skill">IXL EEE: x</a> ' + link("EEE", "IXL AAA: wrong") + "</p>"
    rep = run(mutate(inv, "C", "IXL Group Jam", desc=jam))
    got = {(f["check"], f["severity"]) for f in rep["findings"] if f["section"] == "C"}
    assert ("L8", "MED") in got and ("L7", "MED") in got


def test_due_blank_l9_and_jam_title_l11():
    inv = clean_inventory(tpl, RULES)
    inv = mutate(inv, "G", "IXL Group Jam", due="", title="IXL Group Jam EEE (12/09)")
    rep = run(inv)
    got = {f["check"] for f in rep["findings"] if f["section"] == "G"}
    assert {"L9", "L11"} <= got


def test_snapshot_vs_ledger_vs_inventory_l10_and_l12():
    inv = clean_inventory(tpl, RULES)
    snap = {"C": {"columns": [{"nid": "1001", "title": "9-1 Lesson Quiz"}, {"nid": "5555", "title": "New Column"}]}}
    ledger = {"columns": {"C/1": {"section": "C", "kind": "quiz", "schoologyNid": "1001", "description": "plain"}}}
    rep = run(inv, snapshot=snap, ledger=ledger)
    l10 = [f["message"] for f in rep["findings"] if f["check"] == "L10"]
    assert any("not in ledger" in m for m in l10) and any("not in the inventory" in m for m in l10)
    assert any(f["check"] == "L12" for f in rep["findings"])


def test_web_jam_sets_differ_l13_info():
    inv = clean_inventory(tpl, RULES)
    inv["sections"]["C"]["7"] = item("Web Jam AAA: x (9-1), Nov 16", link("AAA") + " SmartScore 60", pts="3", cat="Engagement")
    inv["sections"]["D"]["8"] = item("Web Jam BBB: x (9-1), Nov 16", link("BBB") + " SmartScore 60", pts="3", cat="Engagement")
    rep = run(inv)
    l13 = [f for f in rep["findings"] if f["check"] == "L13"]
    assert l13 and l13[0]["severity"] == "INFO" and "no Web Jam in G" in l13[0]["message"]


def test_stale_inventory_l15():
    inv = clean_inventory(tpl, RULES)
    inv["capturedAt"] = "2026-12-03T08:00:00-05:00"
    rep = run(inv)
    assert any(f["check"] == "L15" for f in rep["findings"])
    assert rep["ok"]  # staleness is MED, not a hard fail


def test_cli_exit_codes_and_counts_only_output(tmp_path, capsys):
    inv_path = tmp_path / "inv.json"
    bad = clean_inventory(tpl, RULES)
    bad = mutate(bad, "C", "9-1 Lesson Quiz", desc="<p>no links</p>")
    inv_path.write_text(json.dumps(bad), encoding="utf-8")
    lesson_skills = tmp_path / "ls.json"
    lesson_skills.write_text(json.dumps({"lessons": {}, "quizMakeup": PICKS}), encoding="utf-8")
    cat_path = tmp_path / "cat.json"
    cat_path.write_text(json.dumps(CATALOG), encoding="utf-8")
    mll = L
    code = mll.main(["--inventory", str(inv_path), "--lesson-skills", str(lesson_skills), "--catalog", str(cat_path), "--no-url-check",
                     "--no-snapshot", "--ledger", str(tmp_path / "none.json"), "--json", "--now", "2026-12-05T21:00:00+00:00"])
    out = json.loads(capsys.readouterr().out)
    assert code == 1 and out["counts"]["HIGH"] >= 1 and "C" in out["blockingSections"]
    code = mll.main(["--inventory", str(tmp_path / "missing.json"), "--json", "--no-snapshot"])
    assert code == 2 and json.loads(capsys.readouterr().out)["error"] == "inputs_unreadable"


def test_prototype_inventory_shape_is_accepted():
    inv = clean_inventory(tpl, RULES)
    legacy = {sec: inv["sections"][sec] for sec in "CDG"}
    norm = L.normalize_inventory(legacy, captured_at="2026-12-05T17:22:00-05:00")
    assert set(norm["sections"]) == {"C", "D", "G"} and norm["capturedAt"].startswith("2026-12-05")


# --- L17: the canonical Group Jam template
WARMUP_JAM = ('<p dir="ltr">IXL EEE Fake skill eee. Make-up: IXL EEE to SmartScore 60.</p>\n'
              '<p dir="ltr"><strong>Open on IXL:</strong> ' + link("EEE") + '</p>')


def _jam_item(inv, sec, title, desc, nid="9777"):
    inv["sections"][sec][nid] = item(title, desc, pts="100", cat="Engagement", due="12/09/26")
    return inv


def test_l17_flags_a_warmup_style_group_jam_and_passes_the_canonical_one():
    inv = clean_inventory(tpl, RULES)
    title = "IXL Group Jam EEE: Fake skill eee (12/09)"
    ok = tpl.render_group_jam_description("EEE", CATALOG)
    assert [f for f in run(_jam_item(inv, "G", title, ok))["findings"] if f["check"] == "L17"] == []
    rep = run(_jam_item(clean_inventory(tpl, RULES), "G", title, WARMUP_JAM))
    l17 = [f for f in rep["findings"] if f["check"] == "L17"]
    assert len(l17) == 1 and l17[0]["severity"] == "MED" and l17[0]["section"] == "G"
    assert "Warm-up-style" in l17[0]["message"]
    assert rep["ok"], "L17 is MED: it reports, it does not block the apply gate"


def test_l17_ignores_a_cosmetic_dir_attribute_and_make_up_jams():
    inv = clean_inventory(tpl, RULES)
    title = "IXL Group Jam EEE: Fake skill eee (12/09)"
    ok = tpl.render_group_jam_description("EEE", CATALOG).replace("<p>", '<p dir="ltr">', 1)
    assert not [f for f in run(_jam_item(inv, "C", title, ok))["findings"] if f["check"] == "L17"]
    legacy = title + " \u2014 Make-up: IXL EEE SS 60"
    rep = run(_jam_item(clean_inventory(tpl, RULES), "C", legacy, WARMUP_JAM))
    assert not [f for f in rep["findings"] if f["check"] == "L17"]


def test_l17_make_up_wording_on_a_standard_jam_is_info_and_other_drift_is_med():
    title = "IXL Group Jam EEE: Fake skill eee (12/09)"
    madeup = '<p dir="ltr">Missed the Dec 9 IXL Group Jam? Make it up in IXL: do skill EEE until you reach SmartScore 60.</p>\n<p>' + link("EEE") + '</p>'
    rep = run(_jam_item(clean_inventory(tpl, RULES), "D", title, madeup))
    assert [(f["severity"], f["check"]) for f in rep["findings"] if f["check"] == "L17"] == [("INFO", "L17")]
    rep = run(_jam_item(clean_inventory(tpl, RULES), "D", title, "<p>Do the IXL.</p>" + "<p>" + link("EEE") + "</p>"))
    assert [(f["severity"], f["check"]) for f in rep["findings"] if f["check"] == "L17"] == [("MED", "L17")]


def test_2_2_pick_clears_l14_and_qce_slug_is_resolved():
    import schoology_sync_lib as lib
    real_picks = gr.load_quiz_makeup(str(ROOT / "data" / "a2-lesson-skills.json"))
    cat = lib.load_ixl_skill_catalog(str(ROOT))
    assert L.build_slug_map(cat)["match-quadratic-functions-and-graphs"] == "QCE"
    inv = {"capturedAt": "2026-12-05T20:00:00-05:00", "pages": {}, "sections": {}}
    for sec in "CDG":
        inv["sections"][sec] = {"500": item("2-2 Lesson Quiz", tpl.render_quiz_description("2-2", real_picks["2-2"], cat, sec),
                                            due="12/07/26"),
                                "501": item("IXL Group Jam QCE: Match quadratic functions and graphs (12/01)",
                                            tpl.render_group_jam_description("QCE", cat), pts="100", cat="Engagement", due="12/01/26")}
    rep = L.Lint(inventory=inv, rules=RULES, picks=real_picks, catalog=cat, now=NOW, check_urls=False).run()
    assert [f for f in rep["findings"] if f["check"] in ("L14", "L8", "L17", "L7", "L2")] == [], rep["findings"]
    assert all(d["match"] for d in rep["templateDiffs"])
