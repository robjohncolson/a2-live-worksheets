"""Quiz make-up scoring: averaged full SmartScores, cap the final percent, never lower."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import quiz_makeup_score as qms  # noqa: E402


def test_unpracticed_counts_as_zero():
    # 60, unpracticed, unpracticed -> avg 20 / 60 * 100 = 33.333...
    assert qms.makeup_percent([60, None, None]) == 20 / 60 * 100
    assert qms.makeup_percent([None, None, None]) == 0.0


def test_cap_at_100_only_on_the_final_percent():
    # Three 80s average to 80; 80/60*100 would be 133.33, capped at 100.
    assert qms.makeup_percent([80, 80, 80]) == 100.0
    # A single skill of 90 is 150% before the cap.
    assert qms.makeup_percent([90]) == 100.0
    # Exactly at the cap: average 60 -> 100.
    assert qms.makeup_percent([60, 60, 60]) == 100.0


def test_skill_above_60_offsets_a_lower_one():
    # 90 and 30 average to 60 -> 100%. The 90 is not itself capped before averaging.
    assert qms.makeup_percent([90, 30]) == 100.0
    # 80, 40, 60 average to 60 -> 100%.
    assert qms.makeup_percent([80, 40, 60]) == 100.0
    # 45, 45, 45 average to 45 -> 75% (the live 2-1 example).
    assert qms.makeup_percent([45, 45, 45]) == 75.0


def test_never_lowers_the_quiz_score():
    # 75% of 20 is 15; a student who already has 18 stays at 18.
    assert qms.apply_if_higher(18, 75, max_points=20) is None
    # Equal is not a raise.
    assert qms.apply_if_higher(15, 75, max_points=20) is None
    # A 75% make-up raises a 10 to 15.
    assert qms.apply_if_higher(10, 75, max_points=20) == 15
    # Missing / blank is treated as 0, so a positive make-up fills it.
    assert qms.apply_if_higher(None, 75, max_points=20, current_missing=True) == 15
    assert qms.apply_if_higher(None, 0, max_points=20, current_missing=True) is None
