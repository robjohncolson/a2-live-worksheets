"""Decide quiz make-up scores from IXL SmartScores (Robert 2026-12-05).

Rule: make-up % = min(100, avg(full SmartScore over the listed skills, unpracticed=0) / 60 x 100).
It replaces the quiz score only if it is higher. This CLI is manual; the 3:30 ixl_digest path
does not call it (digest writes engagement/assignment columns only).

Reads the saved analytics JSON per skill (roster-local/ixl-<CODE>-<date>.json,
shape {"table": [{firstName, lastName, score, questionsAnswered, last}]}) and the section
roster view (roster-local/roster-view-Period<S>.csv), prints one row per student, and
writes roster-local/quiz/<date>-Period<S>-ixl-replace.json with the qualifiers.

usage: python tools/ixl/ixl_quiz_replace.py <section> <date> <CODE1> <CODE2> ... [--quiz roster-local/quiz/<file>.json]
   e.g. python tools/ixl/ixl_quiz_replace.py D 2026-10-02 W42 BNH PHD --quiz roster-local/quiz/2026-09-28-PeriodD-1-1-quiz.json
"""
import csv, json, re, sys, unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
import sys as _sys
_sys.path.insert(0, str(ROOT / 'tools'))
import quiz_makeup_score as qms  # noqa: E402
sys.stdout.reconfigure(encoding="utf-8")

def norm(s):
    return set(re.sub(r"[^a-z ]", " ", unicodedata.normalize("NFD", s).encode("ascii", "ignore").decode().lower()).split())

def match(name, table):
    n = norm(name)
    m = [x for x in table if norm(x["firstName"] + " " + x["lastName"]) == n]
    if not m:
        m = [x for x in table if len(n & norm(x["firstName"] + " " + x["lastName"])) >= 2
             and norm(x["lastName"]) <= n and norm(x["firstName"]) <= n]
    return m[0] if len(m) == 1 else None

def main():
    argv = sys.argv[1:]
    quiz_path = None
    if "--quiz" in argv:
        i = argv.index("--quiz")
        quiz_path = ROOT / argv[i + 1]
        argv = argv[:i] + argv[i + 2:]
    args = [a for a in argv if not a.startswith("--")]
    section, date, codes = args[0], args[1], args[2:]
    roster = [r for r in csv.DictReader(open(ROOT / f"roster-local/roster-view-Period{section}.csv", encoding="utf8"))
              if r.get("role", "student") == "student" and "colson" not in r["realName"].lower()]
    tables = {}
    for code in codes:
        f = ROOT / f"roster-local/ixl-{code}-{date}.json"
        tables[code] = json.load(open(f, encoding="utf8"))["table"]
    quiz = {}
    if quiz_path and quiz_path.exists():
        q = json.load(open(quiz_path, encoding="utf8"))
        quiz = {s["name"]: s for s in q["students"]}
    out = []
    print(f"{'Student':32} " + " ".join(f"{c:>5}" for c in codes) + "   quiz  -> result")
    for r in roster:
        name = r["realName"]
        scores = {}
        for code in codes:
            m = match(name, tables[code])
            scores[code] = None if m is None else m["score"]
        makeup_pct = qms.makeup_percent(list(scores.values()), threshold=60)
        current = quiz.get(name, {}).get("capped")
        missing = name in quiz.get("_absent", []) or current is None
        new_pts = qms.apply_if_higher(current, makeup_pct, max_points=20, current_missing=missing)
        cur_txt = "abs" if name in quiz.get("_absent", []) else (str(current) if current is not None else "  -")
        result = f"{new_pts:g} (IXL {makeup_pct:g}%)" if new_pts is not None else ("keep" if current is not None else "-")
        print(f"{name:32} " + " ".join(f"{('-' if s is None else s):>5}" for s in scores.values()) + f"   {cur_txt:>4}  -> {result}")
        out.append({"name": name, "scores": scores, "makeupPercent": makeup_pct,
                    "newPoints": new_pts, "raised": new_pts is not None, "currentQuiz": current})
    raised = [o["name"] for o in out if o["raised"]]
    print(f"\nraised: {len(raised)} of {len(roster)} -> {', '.join(raised) or 'none'}")
    dest = ROOT / f"roster-local/quiz/{date}-Period{section}-ixl-replace.json"
    dest.parent.mkdir(parents=True, exist_ok=True)
    json.dump({"section": section, "date": date, "skills": codes, "rule": "min(100, avg(full SmartScores, unpracticed=0)/60*100), raise only",
               "students": out, "raised": raised}, open(dest, "w", encoding="utf8"), indent=2, ensure_ascii=False)
    print("wrote", dest.relative_to(ROOT))

if __name__ == "__main__":
    main()
