"""schoology_sync_lib.py -- pure-logic helpers for the Schoology grade-sync tool.

No I/O, no CDP, stdlib only.
"""

import html
import json
import os
import re
from datetime import date
from urllib.parse import quote

KIND_TO_CATEGORY = {
    'lesson_check': 'Assessments',
    'topic_assessment': 'Assessments',
    'try_it': 'Assignments',
    'flashcard': 'Engagement',
}

# Canonical A2 Ledger policy (Periods C, D, G — Dec 2026).
# Kept separate from legacy KIND_TO_CATEGORY / assignment_points so legacy tests remain intact.
A2_LEDGER_KIND_TO_CATEGORY = {
    'ixl_engagement': 'Engagement',
    'ixl_assignment': 'Assignments',
    'try_it': 'Assignments',
    'quiz': 'Assessments',
    'topic_assessment': 'Assessments',
}

A2_LEDGER_KIND_POINTS = {
    'ixl_engagement': 100,
    'ixl_assignment': 10,
    'try_it': 10,
    'quiz': 20,
    'topic_assessment': 100,
}


def ledger_assignment_category(kind: str) -> str:
    if kind not in A2_LEDGER_KIND_TO_CATEGORY:
        raise KeyError(f'Unknown A2 ledger assignment kind: {kind!r}')
    return A2_LEDGER_KIND_TO_CATEGORY[kind]


def ledger_assignment_points(kind: str) -> int:
    if kind not in A2_LEDGER_KIND_POINTS:
        raise KeyError(f'Unknown A2 ledger assignment kind: {kind!r}')
    return A2_LEDGER_KIND_POINTS[kind]


_DEFAULT_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def load_ixl_skill_catalog(repo_root: str | None = None) -> dict:
    """Load merged IXL Algebra 2 shortcut catalog {code: {code, name, url, directoryId}}."""
    root = repo_root or _DEFAULT_ROOT
    catalog = {}

    map_path = os.path.join(root, 'data', 'ixl-algebra2-skills.json')
    if os.path.exists(map_path):
        with open(map_path, 'r', encoding='utf-8') as f:
            doc = json.load(f)
        for s in doc.get('skills') or []:
            code = str(s.get('code') or '').strip().upper()
            if not code:
                continue
            catalog[code] = {
                'code': code,
                'name': s.get('skill'),
                'directoryId': s.get('directoryId'),
                'url': s.get('url') or s.get('search') or f'https://www.ixl.com/search?q={quote(code)}',
            }

    lesson_path = os.path.join(root, 'content', 'a2', 'lesson-skills.json')
    if os.path.exists(lesson_path):
        with open(lesson_path, 'r', encoding='utf-8') as f:
            doc = json.load(f)
        lessons = doc.get('lessons') if isinstance(doc.get('lessons'), dict) else doc
        for entries in (lessons or {}).values():
            if not isinstance(entries, list):
                continue
            for e in entries:
                code = str(e.get('code') or '').strip().upper()
                if not code:
                    continue
                cur = catalog.get(code, {'code': code, 'name': None, 'directoryId': None, 'url': None})
                catalog[code] = {
                    'code': code,
                    'name': e.get('name') or cur.get('name'),
                    'directoryId': e.get('directoryId') or cur.get('directoryId'),
                    'url': e.get('url') or cur.get('url') or f'https://www.ixl.com/search?q={quote(code)}',
                }
    return catalog


def _format_ixl_html_links(ixl_codes=None, ixl_names=None, ixl_urls=None, catalog=None, style: str = '') -> str:
    codes = [str(c).strip().upper() for c in (ixl_codes or []) if str(c).strip()]
    if not codes:
        return ''
    names = ixl_names or {}
    urls = ixl_urls or {}
    cat = catalog if catalog is not None else load_ixl_skill_catalog()
    links = []
    for code in codes:
        entry = cat.get(code, {})
        name = names.get(code) or entry.get('name') or ''
        url = urls.get(code) or entry.get('url') or f'https://www.ixl.com/search?q={quote(code)}'
        if style == 'jam':
            # Canonical Group Jam link, as it reads live in Schoology: em dash, noreferrer noopener.
            label = f'IXL {code} \u2014 {name}' if name else f'IXL {code}'
            rel = 'noreferrer noopener'
        else:
            label = f'IXL {code} - {name}' if name else f'IXL {code}'
            rel = 'noopener'
        links.append(
            f'<a href="{html.escape(url, quote=True)}" target="_blank" rel="{rel}">'
            f'{html.escape(label)}</a>'
        )
    return ', '.join(links)


def assignment_description(
    kind: str,
    *,
    title: str = '',
    lesson: str = '',
    try_it=None,
    ixl_codes=None,
    ixl_names=None,
    ixl_urls=None,
    catalog=None,
    mode: str | None = None,
    rules_doc=None,
) -> str:
    """Build deterministic self-serve make-up instructions (with clickable IXL links) for Schoology."""
    codes = [str(c).strip().upper() for c in (ixl_codes or []) if str(c).strip()]
    ixl_html = _format_ixl_html_links(codes, ixl_names, ixl_urls, catalog, style='jam' if kind == 'ixl_engagement' else '')
    code_hint = f' (or search code {", ".join(codes)} on IXL Algebra 2)' if codes else ''

    if kind == 'ixl_engagement':
        skill_label = ixl_html or html.escape(title or 'assigned IXL skill')
        if mode == 'group-jam':
            import grading_rules as _gr
            credit = _gr.group_jam_makeup_label(rules_doc if rules_doc is not None else _gr.load_rules())
        else:
            credit = '100/100'
        return (
            f'<p><strong>Daily IXL Engagement:</strong> {skill_label}</p>\n'
            f'<p>Absent or marked <strong>Missing (0)</strong>? Open the link above{code_hint}, '
            'reach <strong>SmartScore 60</strong>, and send a screenshot via Schoology message. '
            f'Once verified on IXL, your Missing (0) becomes <strong>{credit}</strong>.</p>'
        )
    if kind == 'ixl_assignment':
        skill_label = ixl_html or html.escape(title or 'assigned IXL skill')
        return (
            f'<p><strong>IXL Assignment:</strong> {skill_label}</p>'
            '<p>Reach <strong>SmartScore 70</strong> on this IXL skill for full credit '
            '(<strong>10/10</strong>), and send a screenshot via Schoology message if completed late for verification.</p>'
        )
    if kind == 'try_it':
        lesson_part = f'Lesson {lesson}' if lesson else 'this lesson'
        try_it_part = f'Try It {try_it}' if try_it is not None else (title or 'this Try It')
        review_part = f' Extra practice: {ixl_html}.' if ixl_html else ''
        return (
            f'<p>{html.escape(lesson_part)} - {html.escape(try_it_part)}. Graded on accuracy and depth of work (10 pts).</p>'
            '<p>Missing or want a higher grade? Complete or revise this Try It with full work '
            f'in your packet and turn it in anytime.{review_part}</p>'
        )
    if kind == 'quiz':
        lesson_part = f'Lesson {lesson} Quiz' if lesson else (title or 'Lesson Quiz')
        makeup_part = f'Make-up IXL skill(s): {ixl_html}. ' if ixl_html else ''
        return (
            f'<p><strong>{html.escape(lesson_part)} (20 pts).</strong> {makeup_part}'
            'To make up or raise your quiz score, complete the assigned IXL make-up skill(s) '
            'and send a screenshot via Schoology message for verification. '
            "Your make-up score is the average of those skills' SmartScores, out of 60, up to 100%; "
            "it replaces your quiz score only if it's higher.</p>"
        )
    if kind == 'topic_assessment':
        test_label = title or 'Unit Assessment'
        makeup_part = f'Make-up IXL skill set: {ixl_html}. ' if ixl_html else ''
        return (
            f'<p><strong>{html.escape(test_label)} (100 pts).</strong> {makeup_part}'
            'To make up or replace your assessment score, complete the assigned unit IXL '
            'recovery set and send a screenshot via Schoology message for verification '
            '(full replacement, never lowers your grade).</p>'
        )
    return title or ''


def classify_lesson_key(lesson_key: str) -> str:
    key = str(lesson_key or '').upper().replace('_', '-')
    if key.startswith(('TA-', 'TA:')) or 'TOPIC-ASSESSMENT' in key:
        return 'topic_assessment'
    if key.startswith(('LC-', 'LC:')) or 'LESSON-CHECK' in key:
        return 'lesson_check'
    if key.startswith(('BL-', 'BL:', 'FC-', 'FC:')) or 'FLASHCARD' in key:
        return 'flashcard'
    return 'try_it'



# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

def _parse_unit_from_key(lesson_key: str) -> str:
    """Extract the unit number from a progress-check or poster key.

    Handles: "PC3", "PC_U3", "U3-PC", "U3PC", "POSTER_U4", "U4-POSTER".
    Returns the unit digit string, or '?' if not found.
    """
    # Look for a digit sequence that follows 'U', or a standalone digit sequence
    # adjacent to 'PC' or 'POSTER'.
    upper = lesson_key.upper()

    # Explicit "U<n>" pattern
    m = re.search(r'U(\d+)', upper)
    if m:
        return m.group(1)

    # Trailing digits on keys like "PC3", "POSTER4"
    m = re.search(r'(\d+)', upper)
    if m:
        return m.group(1)

    return '?'


def _parse_topic_numbers(lesson_key: str):
    """Return (unit, topic_range) strings from a lesson key like "4.1-2" or "U4.1".

    Returns (unit_str, topic_str) where topic_str may include a dash range.
    Returns (lesson_key, '') on parse failure.
    """
    # Strip leading 'U' or 'u'
    stripped = re.sub(r'^[Uu]', '', lesson_key)

    # Match  <unit>.<topic>  or  <unit>.<topic_start>-<topic_end>
    m = re.match(r'^(\d+)\.(\d+(?:-\d+)?)$', stripped)
    if m:
        return m.group(1), m.group(2)

    return lesson_key, ''


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def assignment_title(kind: str, lesson_key: str, topic_name: str | None = None) -> str:
    label = {'lesson_check': 'Lesson check', 'topic_assessment': 'Topic assessment',
             'try_it': 'Try-It', 'flashcard': 'Flashcards'}.get(kind, kind)
    return f'{label} {topic_name or lesson_key}'



def assignment_points(kind: str | None = None) -> int:
    return {'lesson_check': 10, 'topic_assessment': 100, 'try_it': 2, 'flashcard': 1}.get(kind, 2)



def marking_period_for_date(date_iso: str, mp_ranges: dict) -> str | None:
    """Return the grading_period_id that contains date_iso (inclusive), or None.

    mp_ranges format::
        { grading_period_id: {'start': 'YYYY-MM-DD', 'end': 'YYYY-MM-DD'} }

    ISO date strings compare correctly as plain strings (lexicographic == chronological).
    A None or empty date_iso returns None.
    """
    if not date_iso:
        return None

    for period_id, bounds in mp_ranges.items():
        start = bounds.get('start', '')
        end = bounds.get('end', '')
        if start and end and start <= date_iso <= end:
            return period_id

    return None


def should_push(target_value, last_synced_value, tol: float = 1e-9) -> bool:
    """Decide whether a grade needs to be pushed to Schoology.

    Rules:
      - target_value is None  -> False  (nothing to push)
      - last_synced_value is None and target is not None -> True (first push)
      - Both numeric: True iff abs difference > tol
      - Non-numeric fallback: compare as strings
    """
    if target_value is None:
        return False

    if last_synced_value is None:
        return True

    try:
        return abs(float(target_value) - float(last_synced_value)) > tol
    except (TypeError, ValueError):
        return str(target_value) != str(last_synced_value)


def plan_assignment_work(scope_keys: list, existing: dict) -> dict:
    """Split scope_keys into assignments that need creating vs. those that can be reused.

    existing format::
        { lesson_key: {'schoology_assignment_id': id_or_None} }

    Returns::
        {'create': [...], 'reuse': [...]}

    Order follows scope_keys; duplicates are removed (first occurrence wins).
    """
    seen = set()
    create = []
    reuse = []

    for key in scope_keys:
        if key in seen:
            continue
        seen.add(key)

        row = existing.get(key)
        if row is None:
            create.append(key)
        else:
            sid = row.get('schoology_assignment_id')
            if sid is None:
                create.append(key)
            else:
                reuse.append(key)

    return {'create': create, 'reuse': reuse}


def compute_sync_actions(targets: dict, last_synced: dict) -> dict:
    """Determine which grade entries need pushing vs. skipping.

    targets / last_synced are keyed by any hashable id
    (e.g. a (student_id, lesson_key) tuple or a plain string).

    Returns::
        {
          'push': [keys where should_push is True],
          'skip': [keys where target is not None but should_push is False],
        }

    Keys whose target is None are omitted entirely.
    Iteration order follows targets.
    """
    push = []
    skip = []

    for key, target_value in targets.items():
        if target_value is None:
            continue

        last_value = last_synced.get(key)
        if should_push(target_value, last_value):
            push.append(key)
        else:
            skip.append(key)

    return {'push': push, 'skip': skip}
