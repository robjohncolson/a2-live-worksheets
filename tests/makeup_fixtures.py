"""Fake-data builders for the make-up lint/template tests. No real students, no real classes."""
import copy

BASE = "https://www.ixl.com/math/algebra-2/"
CATALOG = {
    c: {"code": c, "name": f"Fake skill {c.lower()}", "url": BASE + f"fake-skill-{c.lower()}"}
    for c in ("AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG")
}
PICKS = {
    "9-1": {"codes": ["AAA", "BBB", "CCC"], "threshold": 60, "rule": "average", "partialCredit": True,
            "topic": "Fake Topic", "taken": {"C": "2026-11-17", "D": "2026-11-23", "G": "2026-11-19"},
            "makeupPages": {"G": {"nid": "900001", "title": "Make-up: 9-1 Lesson Quiz (Nov 19)"}},
            "decidedOn": "2026-12-05", "decidedBy": "test", "reason": "fake"},
    "9-2": {"codes": ["DDD"], "threshold": 60, "rule": "average", "partialCredit": True, "topic": "Single",
            "taken": {"C": "2026-12-07", "D": "2026-12-08", "G": "2026-12-09"},
            "decidedOn": "2026-12-05", "decidedBy": "test", "reason": "fake"},
}


def link(code, text=None):
    return (f'<a href="{CATALOG[code]["url"]}" target="_blank" rel="noreferrer noopener">'
            f'{text or "IXL " + code + ": " + CATALOG[code]["name"]}</a>')


def item(title, desc="", pts="20", cat="Assessments", due="11/17/26", has_box=True):
    import re
    return {"title": title, "pts": pts, "cat": cat, "period": "Marking Period 2: 11/07/26 - 1/22/27",
            "due": due, "published": True, "hasBox": has_box, "desc": desc,
            "hrefs": re.findall(r'href="([^"]+)"', desc)}


def clean_inventory(templates, rules):
    """Every section renders 9-1 and 9-2 straight from the templates (should lint clean)."""
    inv = {"capturedAt": "2026-12-05T20:00:00-05:00", "sections": {}, "pages": {}}
    for i, sec in enumerate("CDG"):
        q1 = templates.render_quiz_description("9-1", PICKS["9-1"], CATALOG, sec)
        q2 = templates.render_quiz_description("9-2", PICKS["9-2"], CATALOG, sec)
        jam = templates.render_group_jam_description("EEE", CATALOG)
        inv["sections"][sec] = {
            f"10{i}1": item("9-1 Lesson Quiz", q1),
            f"10{i}2": item("9-2 Lesson Quiz", q2),
            f"10{i}3": item(templates.render_group_jam_title("EEE", CATALOG, "12/03"), jam, pts="100",
                            cat="Engagement", due="12/03/26"),
        }
    inv["pages"]["900001"] = {"title": "Make-up: 9-1 Lesson Quiz (Nov 19)", "sections": ["G"],
                              "body": templates.render_makeup_page_body("9-1", PICKS["9-1"], CATALOG, "G"),
                              "links": [CATALOG[c]["url"] for c in ("AAA", "BBB", "CCC")]}
    return inv


def mutate(inv, sec, title_prefix, **fields):
    inv = copy.deepcopy(inv)
    import re
    for nid, e in inv["sections"][sec].items():
        if e["title"].startswith(title_prefix):
            e.update(fields)
            if "desc" in fields:
                e["hrefs"] = re.findall(r'href="([^"]+)"', fields["desc"])
    return inv
