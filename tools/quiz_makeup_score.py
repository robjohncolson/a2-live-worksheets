"""Pure quiz make-up scoring (Robert 2026-12-05).

make-up % = min(100, avg(full SmartScore over the listed skills, unpracticed=0) / 60 x 100).
Each skill's full SmartScore goes into the average; only the final make-up percent is capped
at 100%. The quiz score is replaced only if the make-up is higher (never lowered).

Used by tools/ixl/ixl_quiz_replace.py and tests. The 3:30 ixl_digest / push_apply path does
not call this: digest writes engagement/assignment columns only, and push_apply only pushes
already-recorded ledger raises.
"""
from __future__ import annotations

from typing import Optional, Sequence


Number = Optional[float]


def makeup_percent(smart_scores: Sequence[Number], *, threshold: int = 60) -> float:
    """Return the make-up percent (0-100) for one quiz.

    `smart_scores` is one entry per listed skill, in any order. None / missing = unpracticed = 0.
    Full SmartScores are averaged (a 90 can offset a 30). The cap is applied only after
    avg/threshold*100, never to individual skills.
    """
    if not smart_scores:
        raise ValueError("makeup_percent needs at least one skill")
    if threshold <= 0:
        raise ValueError("threshold must be positive")
    vals = [0.0 if s is None else float(s) for s in smart_scores]
    avg = sum(vals) / len(vals)
    return min(100.0, avg / float(threshold) * 100.0)


def quiz_points(percent: float, *, max_points: float = 20) -> float:
    """Convert a make-up percent to quiz points (exact; no rounding)."""
    return float(percent) / 100.0 * float(max_points)


def apply_if_higher(
    current: Number,
    makeup_pct: float,
    *,
    max_points: float = 20,
    current_missing: bool = False,
) -> Optional[float]:
    """New quiz points if the make-up raises the score; otherwise None (no change).

    A blank or missing current is treated as 0, so a positive make-up fills it.
    """
    target = quiz_points(makeup_pct, max_points=max_points)
    if current_missing or current is None:
        prev = 0.0
    else:
        prev = float(current)
    if target > prev:
        return target
    return None
