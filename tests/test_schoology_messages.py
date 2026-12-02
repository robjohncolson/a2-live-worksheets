"""Unit tests for tools/schoology_messages.py (FakeCDP + make-up claim triage)."""
from __future__ import annotations

import json
import os
import sys
import tempfile
import types
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(TESTS_DIR)
sys.path.insert(0, os.path.join(REPO_ROOT, "tools"))
sys.path.insert(0, os.path.join(REPO_ROOT, "tools", "cdp"))

sys.modules.setdefault(
    "websocket",
    types.SimpleNamespace(WebSocketTimeoutException=TimeoutError, create_connection=None),
)

import schoology_messages as msg  # noqa: E402


class FakeMessageCDP:
    def __init__(self, has_form=True, has_submit=True):
        self.has_form = has_form
        self.has_submit = has_submit
        self.urls = []
        self.evals = []

    def attach_url(self, url, wait_ms=0):
        self.urls.append(url)

    def send(self, method, params):
        pass

    def eval_js(self, expr):
        self.evals.append(expr)
        if "edit-subject" in expr:
            return self.has_form
        if "edit-submit" in expr:
            return self.has_submit
        return None


class TestSchoologyMessages(unittest.TestCase):
    def test_extract_makeup_claims_filters_non_makeup_and_extracts_ixl_codes(self):
        messages = [
            {
                "id": "m1",
                "senderName": "Jordan Patel",
                "senderUid": "901",
                "subject": "2-1 quiz makeup",
                "body": "I finished IXL KQL to SmartScore 74 and URV too!",
                "hasAttachment": True,
                "receivedAt": "2026-12-04T19:00:00Z",
            },
            {
                "id": "m2",
                "senderName": "Samira Brooks",
                "senderUid": "902",
                "subject": "Question about locker",
                "body": "Where is room 204?",
                "hasAttachment": False,
                "receivedAt": "2026-12-04T19:05:00Z",
            },
        ]
        claims = msg.extract_makeup_claims(messages, skill_codes={"KQL", "URV", "78A"})
        self.assertEqual(len(claims), 1)
        self.assertEqual(claims[0]["claimedCodes"], ["KQL", "URV"])
        self.assertEqual(claims[0]["claimedSmartScore"], 74)
        self.assertEqual(claims[0]["lessonRef"], "2-1")

    def test_send_student_message_and_dry_run_cli(self):
        fake = FakeMessageCDP()
        res = msg.send_student_message(fake, "8537065947", "901", "Check-in", "Please finish KQL")
        self.assertEqual(res, {"ok": True, "error": None})
        self.assertTrue(fake.urls[0].endswith("/course/8537065947/message_user/901"))

        with tempfile.TemporaryDirectory() as tmp:
            drafts_path = os.path.join(tmp, "nudges.json")
            with open(drafts_path, "w", encoding="utf-8") as f:
                json.dump({"queues": {"C": {"drafts": [{"section": "C", "username": "u1"}]}}}, f)
            rc = msg.main(["--send", drafts_path, "--dry-run"])
            self.assertEqual(rc, 0)


if __name__ == "__main__":
    unittest.main()
