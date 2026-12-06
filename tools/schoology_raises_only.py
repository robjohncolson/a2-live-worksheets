"""Pure raises-only plan validation. No Edge, no network, no student I/O."""
from __future__ import annotations


def is_score_raise(action: dict) -> bool:
    """True iff the action raises a grade: not missing, and target > current (or filling a blank/missing)."""
    if action.get("targetMissing"):
        return False
    if action.get("teacherPinned"):
        return False
    try:
        target = float(action["targetScore"])
    except (TypeError, ValueError, KeyError):
        return False
    prev_missing = action.get("prevMissing")
    prev_score = action.get("prevScore")
    if prev_missing or prev_score is None:
        return target > 0
    try:
        return target > float(prev_score)
    except (TypeError, ValueError):
        return False


def validate_raises_only(plan: dict) -> dict:
    """Fail closed unless the plan is raises-only: no creates, no deletes, no lowers, pinned skipped, every action a raise."""
    reasons: list[str] = []
    creates = plan.get("createColumns") or []
    if creates:
        reasons.append("creates")
    deletes = plan.get("deleteColumns") or plan.get("deleteActions") or []
    if deletes:
        reasons.append("deletes")
    blocked = plan.get("blockedLower") or []
    if blocked:
        reasons.append("blockedLower")
    actions = plan.get("cellActions") or []
    if any(a.get("teacherPinned") for a in actions):
        reasons.append("pinned_not_skipped")
    non_raises = [a for a in actions if not is_score_raise(a)]
    if non_raises:
        reasons.append("non_raise")
    return {
        "ok": not reasons,
        "reasons": reasons,
        "createColumns": len(creates),
        "deleteActions": len(deletes),
        "blockedLowerCount": len(blocked),
        "cellActions": len(actions),
        "raiseActions": len(actions) - len(non_raises),
        "nonRaiseActions": len(non_raises),
        "teacherPinnedSkippedCount": len(plan.get("teacherPinnedSkipped") or []),
    }


def load_section_snapshot(data: dict, section: str) -> dict:
    """Pick one section from an ALL wrapper or return a single-section snapshot."""
    sec = str(section or "").strip().upper().replace("PERIOD", "").strip()
    if isinstance(data, dict) and sec in data and isinstance(data[sec], dict):
        return data[sec]
    if isinstance(data, dict) and (data.get("columns") is not None or data.get("cells") is not None):
        return data
    raise ValueError(f"No snapshot for section {sec}")


def plan_summary(plan: dict, validation: dict | None = None) -> dict:
    out = {
        "createColumns": len(plan.get("createColumns") or []),
        "reuseColumns": len(plan.get("reuseColumns") or {}),
        "cellActions": len(plan.get("cellActions") or []),
        "skippedCount": plan.get("skippedCount") or 0,
        "blockedLowerCount": len(plan.get("blockedLower") or []),
        "teacherOverridesCount": len(plan.get("teacherOverrides") or []),
        "teacherPinnedSkippedCount": len(plan.get("teacherPinnedSkipped") or []),
        "missingLinkWarningsCount": len(plan.get("missingLinkWarnings") or []),
    }
    if validation is not None:
        out["raisesOnly"] = validation
    return out
