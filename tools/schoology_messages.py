"""schoology_messages.py -- Schoology nudge sender (CDP) & make-up message triage.

Defaults strictly to --dry-run. Live message sends require explicit --send.
ASCII only. LF line endings.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from typing import Optional

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
DEFAULT_SKILL_MAP = os.path.join(REPO_ROOT, "data", "ixl-algebra2-skills.json")

sys.path.insert(0, SCRIPT_DIR)
import schoology_ops as ops  # noqa: E402


def message_user_url(course_id: str, student_uid: str) -> str:
    return f"{ops.SCHOOLOGY_BASE}/course/{course_id}/message_user/{student_uid}"


def send_student_message(cdp, course_id: str, student_uid: str, subject: str, body: str) -> dict:
    """Navigate to Schoology's per-student message form, fill subject/body, and submit."""
    if not course_id or not student_uid:
        return {"ok": False, "error": "course_id and student_uid are required"}

    cdp.attach_url(message_user_url(course_id, student_uid), wait_ms=3000)
    try:
        cdp.send("Page.bringToFront", {})
        cdp.send("Emulation.setFocusEmulationEnabled", {"enabled": True})
    except Exception:  # noqa: BLE001
        pass

    filled = cdp.eval_js(
        "(function(){"
        "  var subj = document.querySelector('input[name=\"subject\"], input#edit-subject');"
        "  var msg  = document.querySelector('textarea[name=\"message\"], textarea[name=\"body\"], textarea#edit-message');"
        "  if (!subj || !msg) return false;"
        f"  subj.value = {json.dumps(subject)};"
        "  subj.dispatchEvent(new Event('input', {bubbles:true}));"
        "  subj.dispatchEvent(new Event('change', {bubbles:true}));"
        f"  msg.value = {json.dumps(body)};"
        "  msg.dispatchEvent(new Event('input', {bubbles:true}));"
        "  msg.dispatchEvent(new Event('change', {bubbles:true}));"
        "  return true;"
        "})()"
    )
    if not filled:
        return {"ok": False, "error": "Schoology message subject/body inputs not found"}

    time.sleep(0.3)
    clicked = cdp.eval_js(
        "(function(){"
        "  var btn = document.querySelector('input#edit-submit, button[type=\"submit\"]');"
        "  if (!btn) return false;"
        "  btn.click();"
        "  return true;"
        "})()"
    )
    if not clicked:
        return {"ok": False, "error": "Message submit button not found"}

    time.sleep(1.5)
    return {"ok": True, "error": None}


def extract_makeup_claims(messages: list[dict], skill_codes: Optional[set[str]] = None) -> list[dict]:
    """Extract structured IXL / quiz make-up claims from raw Schoology inbox messages."""
    valid_codes = {str(c).upper() for c in (skill_codes or set()) if c}
    claims = []
    for msg in messages or []:
        text = f"{msg.get('subject') or ''}\n{msg.get('body') or ''}"
        has_att = bool(msg.get("hasAttachment"))
        is_makeup_topic = bool(re.search(r"ixl|make[\s-]*up|quiz|smart\s*score|try[\s-]*it|screenshot", text, re.I))
        if not has_att and not is_makeup_topic:
            continue

        tokens = re.findall(r"\b([A-Z0-9]{3})\b", text.upper())
        if valid_codes:
            matched_codes = list(dict.fromkeys(t for t in tokens if t in valid_codes))
        else:
            matched_codes = list(dict.fromkeys(t for t in tokens if re.search(r"[A-Z]", t)))

        score_match = re.search(r"(?:smart\s*score|score|got|reached)?\s*[:=]?\s*(\d{2,3})\s*%?", text, re.I)
        claimed_score = int(score_match.group(1)) if score_match else None
        if claimed_score is not None and not (0 <= claimed_score <= 100):
            claimed_score = None

        lesson_match = re.search(r"\b(\d+-\d+)\b", text)
        claims.append({
            "messageId": msg.get("id"),
            "rawName": msg.get("senderName"),
            "schoologyUid": msg.get("senderUid"),
            "username": msg.get("username"),
            "receivedAt": msg.get("receivedAt"),
            "hasAttachment": has_att,
            "claimedCodes": matched_codes,
            "claimedSmartScore": claimed_score,
            "lessonRef": lesson_match.group(1) if lesson_match else None,
        })
    return claims


def _load_valid_skill_codes(skill_map_path: str = DEFAULT_SKILL_MAP) -> set[str]:
    if not os.path.exists(skill_map_path):
        return set()
    with open(skill_map_path, "r", encoding="utf-8") as f:
        doc = json.load(f)
    return {str(s.get("code", "")).upper() for s in (doc.get("skills") or []) if s.get("code")}


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="Send approved Schoology nudges or triage make-up messages.")
    p.add_argument("--send", default=None, help="Path to nudges JSON; if omitted or with --dry-run, sends nothing.")
    p.add_argument("--dry-run", action="store_true", help="Default safe preview mode.")
    p.add_argument("--sent-out", default=None, help="Optional JSON path to record sent nudge receipts.")
    p.add_argument("--triage-file", default=None, help="Raw messages JSON to parse into make-up verification claims.")
    p.add_argument("--out", default=None, help="Output JSON path for triaged make-up claims.")
    p.add_argument("--skill-map", default=DEFAULT_SKILL_MAP)
    args = p.parse_args(argv)

    if args.triage_file:
        with open(args.triage_file, "r", encoding="utf-8") as f:
            msgs = json.load(f)
        codes = _load_valid_skill_codes(args.skill_map)
        claims = extract_makeup_claims(msgs if isinstance(msgs, list) else msgs.get("messages", []), codes)
        if args.out:
            os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
            with open(args.out, "w", encoding="utf-8") as f:
                json.dump({"claims": claims}, f, indent=2)
                f.write("\n")
        print(json.dumps({"ok": True, "claimsExtracted": len(claims), "out": args.out}))
        return 0

    if not args.send:
        print(json.dumps({"ok": True, "mode": "dry-run", "message": "Pass --send <nudges.json> (and omit --dry-run) to send."}))
        return 0

    with open(args.send, "r", encoding="utf-8") as f:
        doc = json.load(f)
    drafts = []
    for q in (doc.get("queues") or {}).values():
        drafts.extend(q.get("drafts") or [])
    if not drafts and isinstance(doc.get("drafts"), list):
        drafts = doc["drafts"]

    if args.dry_run:
        print(json.dumps({"ok": True, "mode": "dry-run", "wouldSend": len(drafts)}))
        return 0

    cdp = ops.connect()
    sent = []
    errors = []
    for d in drafts:
        uid = d.get("schoologyUid")
        if not uid:
            errors.append(f"Missing schoologyUid for {d.get('username')}")
            continue
        res = send_student_message(cdp, str(d["courseId"]), str(uid), d["subject"], d["body"])
        if res.get("ok"):
            sent.append({"section": d["section"], "username": d["username"], "items": d["items"], "subject": d["subject"]})
        else:
            errors.append(res.get("error"))

    if args.sent_out:
        os.makedirs(os.path.dirname(os.path.abspath(args.sent_out)), exist_ok=True)
        with open(args.sent_out, "w", encoding="utf-8") as f:
            json.dump({"sent": sent}, f, indent=2)
            f.write("\n")

    print(json.dumps({"ok": not errors, "sentCount": len(sent), "errorCount": len(errors)}))
    return 0 if not errors else 1


if __name__ == "__main__":
    raise SystemExit(main())
