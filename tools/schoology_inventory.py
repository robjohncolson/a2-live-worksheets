#!/usr/bin/env python3
"""schoology_inventory.py -- READ-ONLY inventory of make-up text in Schoology (for makeup_links_lint).

Per section: every gradebook assignment's title, points, category, marking period, due date,
published flag and description (with its links), plus the body of every linked Make-up Page and
of every page titled 'Make-up:' in the Q2 materials folders.

How it reads without touching anything: it attaches to the already-running Edge CDP session on
port 9223 and runs same-origin fetch() GETs inside an existing Schoology tab, parsing the HTML with
DOMParser in the page. It never navigates, clicks, opens or closes a tab, never submits a form and
never launches Edge (exits 2 when Edge is not running). The assignment list comes from the latest
gradebook snapshot (column nids); no student rows are read or written.

  python tools/schoology_inventory.py --section ALL [--snapshot snapshot-ALL.json] [--out PATH] [--no-tree]

Writes roster-local/gradebook/lint/inventory-<date>.json and prints a counts-only JSON summary.
ASCII only. LF line endings.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime
from typing import Callable, Optional
from urllib.request import urlopen

SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(SCRIPT_DIR)
GRADEBOOK_DIR = os.path.join(REPO_ROOT, "roster-local", "gradebook")
LINT_DIR = os.path.join(GRADEBOOK_DIR, "lint")
SCHOOLOGY_BASE = "https://lynnschools.schoology.com"
COURSES = {"C": "8537065947", "D": "8537065922", "G": "8537065934"}
DEFAULT_PORT = 9223
HREF_RE = re.compile(r'<a\b[^>]*href="([^"]+)"', re.I)
PAGE_RE = re.compile(r"/page/(\d+)")

# In-page readers. Each returns only teacher-authored fields.
# In-page parsers (synchronous; no fetch, no navigation). The HTML is fetched browser-side with
# CDP Network.loadNetworkResource for the tab's own frame (credentialed GET, same session), which
# also works when Edge has put the background tab to sleep. Nothing is clicked, typed or submitted.
FORM_JS = r"""((html, status) => {
  const d = new DOMParser().parseFromString(html, 'text/html');
  const q = s => d.querySelector(s);
  const sel = s => { const e = q(s); return e && e.selectedIndex >= 0 ? e.options[e.selectedIndex].text : null; };
  const ta = q('textarea[name="description"]'); const pub = q('input[name="published"]');
  const due = q('input[name="due_date[date]"], input[name="due_date"]');
  return {status, form: !!q('form#s-grade-item-add-form'), title: (q('input[name="title"]') || {}).value || null,
          pts: (q('input[name="max_points"]') || {}).value || null, cat: sel('select[name="grading_category_id"]'),
          period: sel('select[name="grading_period_id"]'), due: due ? due.value : null, hasBox: !!ta,
          desc: ta ? ta.value : '', published: pub ? pub.checked : null};
})"""

PAGE_JS = r"""((html, status) => {
  const d = new DOMParser().parseFromString(html, 'text/html');
  const body = d.querySelector('.s-page-summary') || d.querySelector('.s-page-content-full .s-rte');
  const t = d.querySelector('.s-page-title, h2.page-title');
  return {status, title: t ? t.textContent.trim() : null, body: body ? body.innerHTML.trim() : null,
          links: body ? [...body.querySelectorAll('a[href]')].map(a => a.getAttribute('href')) : []};
})"""

FOLDER_JS = r"""((html, status) => {
  const d = new DOMParser().parseFromString(html, 'text/html');
  const items = [];
  d.querySelectorAll('tr.dr[id^="n-"]').forEach(t => {
    const a = t.querySelector('.item-title a'); const tp = (t.className.match(/type-(\S+)/) || [])[1];
    items.push({nid: t.id.slice(2), kind: tp || '', title: a ? a.textContent.trim() : ''});
  });
  const folders = [];
  d.querySelectorAll('tr.dr a[href*="materials?f="]').forEach(a => {
    const m = (a.getAttribute('href') || '').match(/f=(\d+)/);
    if (m) folders.push({id: m[1], title: a.textContent.replace(/^Folder\./, '').trim()});
  });
  return {status, items, folders};
})"""

EVAL_TIMEOUT_S = 45


class InventoryError(Exception):
    def __init__(self, code: str, msg: str = ""):
        super().__init__(msg or code)
        self.code = code


class CdpReader:
    """Minimal CDP client: attach to an existing Schoology tab; GET pages browser-side and parse in-page.

    Reader protocol (also used by the tests' fake): read(js_parser, url) -> dict.
    """

    def __init__(self, port: int = DEFAULT_PORT):
        try:
            tabs = json.loads(urlopen(f"http://127.0.0.1:{port}/json/list", timeout=5).read())
        except Exception:
            raise InventoryError("edge_not_running", f"no Edge CDP on port {port}")
        pages = [t for t in tabs if t.get("type") == "page" and str(t.get("url", "")).startswith(SCHOOLOGY_BASE)]
        if not pages:
            raise InventoryError("no_schoology_tab", "no open Schoology tab to read from")
        # Prefer tabs that are not edit forms, so we never sit beside someone's unsaved edit.
        calm = [t for t in pages if "/edit" not in t["url"]] + [t for t in pages if "/edit" in t["url"]]
        import websocket  # websocket-client, same dependency as tools/cdp/edge.py
        self._timeout_exc = websocket.WebSocketTimeoutException
        self.ws = None
        self._id = 0
        for t in calm:
            try:
                self.ws = websocket.create_connection(t["webSocketDebuggerUrl"], timeout=EVAL_TIMEOUT_S,
                                                      suppress_origin=True)
                self.frame = self._call("Page.getFrameTree")["frameTree"]["frame"]["id"]
                status, _ = self.get(SCHOOLOGY_BASE + "/home")
                if 200 <= status < 400:
                    return
            except InventoryError:
                pass
            except Exception:
                pass
            self.close()
            self.ws = None
        raise InventoryError("no_responsive_tab", "no Schoology tab could serve a read-only GET")

    def _call(self, method: str, params: Optional[dict] = None) -> dict:
        self._id += 1
        self.ws.send(json.dumps({"id": self._id, "method": method, "params": params or {}}))
        while True:
            try:
                msg = json.loads(self.ws.recv())
            except self._timeout_exc:
                raise InventoryError("cdp_timeout", f"{method} timed out")
            if msg.get("id") == self._id:
                if "error" in msg:
                    raise InventoryError("cdp_error", str(msg["error"])[:200])
                return msg.get("result", {})

    def get(self, url: str) -> tuple[int, str]:
        """Credentialed GET for this tab's frame (read-only). Returns (status, html)."""
        import base64
        if url.startswith("/"):
            url = SCHOOLOGY_BASE + url
        if not url.startswith(SCHOOLOGY_BASE + "/"):
            raise InventoryError("bad_url", "only Schoology URLs are read")
        res = self._call("Network.loadNetworkResource", {
            "frameId": self.frame, "url": url,
            "options": {"disableCache": False, "includeCredentials": True}}).get("resource", {})
        status = int(res.get("httpStatusCode") or 0)
        handle, chunks = res.get("stream"), []
        while handle:
            c = self._call("IO.read", {"handle": handle, "size": 1 << 20})
            chunks.append(base64.b64decode(c["data"]) if c.get("base64Encoded") else c.get("data", "").encode("utf-8"))
            if c.get("eof"):
                self._call("IO.close", {"handle": handle})
                break
        return status, b"".join(chunks).decode("utf-8", "replace")

    def eval(self, expression: str):
        res = self._call("Runtime.evaluate", {"expression": expression, "returnByValue": True})
        if res.get("exceptionDetails"):
            raise InventoryError("js_error", "in-page parse failed")
        return res.get("result", {}).get("value")

    def read(self, js: str, url: str) -> dict:
        status, html = self.get(url)
        if status != 200:
            return {"status": status}
        return self.eval(f"({js})({json.dumps(html)}, {status})") or {"status": status}

    def close(self):
        try:
            if self.ws is not None:
                self.ws.close()
        except Exception:
            pass


def edit_url(course: str, nid: str) -> str:
    return f"/assignment/edit/{course}/{nid}/basic?topic=true"


def read_form(ev: Callable[[str, str], dict], course: str, nid: str) -> dict:
    return ev(FORM_JS, edit_url(course, nid)) or {}


def read_page(ev: Callable[[str, str], dict], nid: str) -> dict:
    return ev(PAGE_JS, f"/page/{nid}") or {}


def read_folder(ev: Callable[[str, str], dict], course: str, folder: Optional[str]) -> dict:
    u = f"/course/{course}/materials" + (f"?f={folder}" if folder else "")
    return ev(FOLDER_JS, u) or {}


def section_nids(snapshot: dict, sec: str) -> list[dict]:
    return [{"nid": str(c["nid"]), "title": c.get("title") or ""}
            for c in (snapshot.get(sec) or {}).get("columns") or [] if c.get("nid")]


def q2_makeup_pages(ev, course: str, depth: int = 3) -> dict:
    """{nid: title} of pages titled 'Make-up:' under the Q2 folder (root -> Q2 -> weeks -> days)."""
    root = read_folder(ev, course, None)
    q2 = [f for f in root.get("folders") or [] if f["title"].startswith("Q2")]
    found, queue = {}, [(f["id"], 0) for f in q2[:1]]
    seen = set()
    while queue:
        fid, d = queue.pop(0)
        if fid in seen:
            continue
        seen.add(fid)
        lst = read_folder(ev, course, fid)
        for it in lst.get("items") or []:
            if it.get("kind") == "page" and it.get("title", "").startswith("Make-up:"):
                found[it["nid"]] = it["title"]
        if d < depth:
            queue.extend((f["id"], d + 1) for f in lst.get("folders") or [])
    return found


def build_inventory(ev: Callable[[str, str], dict], snapshot: dict, sections: list[str], *, tree: bool = True,
                    now: Optional[str] = None) -> dict:
    inv = {"kind": "a2-makeup-inventory", "version": 1,
           "capturedAt": now or datetime.now().astimezone().isoformat(timespec="seconds"),
           "sections": {}, "pages": {}, "errors": []}
    page_secs: dict[str, set] = {}
    for sec in sections:
        course = COURSES[sec]
        inv["sections"][sec] = {}
        for col in section_nids(snapshot, sec):
            f = read_form(ev, course, col["nid"])
            if f.get("status") != 200 or not f.get("form"):
                inv["errors"].append({"section": sec, "nid": col["nid"], "error": f"form_status_{f.get('status')}"})
                continue
            desc = f.get("desc") or ""
            hrefs = HREF_RE.findall(desc)
            inv["sections"][sec][col["nid"]] = {
                "title": f.get("title") or col["title"], "pts": f.get("pts"), "cat": f.get("cat"),
                "period": f.get("period"), "due": f.get("due") or "", "published": f.get("published"),
                "hasBox": f.get("hasBox"), "descLen": len(desc), "hrefs": hrefs, "desc": desc,
            }
            for h in hrefs:
                m = PAGE_RE.search(h)
                if m and ("schoology.com" in h or h.startswith("/")):
                    page_secs.setdefault(m.group(1), set()).add(sec)
        if tree:
            try:
                for nid in q2_makeup_pages(ev, course):
                    page_secs.setdefault(nid, set()).add(sec)
            except InventoryError:
                inv["errors"].append({"section": sec, "error": "materials_tree_unreadable"})
    for nid, secs in sorted(page_secs.items()):
        p = read_page(ev, nid)
        if p.get("status") != 200:
            inv["errors"].append({"page": nid, "error": f"page_status_{p.get('status')}"})
            continue
        inv["pages"][nid] = {"title": p.get("title") or "", "body": p.get("body"), "links": p.get("links") or [],
                             "sections": sorted(secs)}
    return inv


def summary(inv: dict, out_path: str) -> dict:
    return {
        "ok": not inv["errors"], "mode": "inventory", "out": out_path,
        "sections": {s: {"assignmentsCount": len(v),
                         "withIxlLinkCount": sum(1 for e in v.values() if any("ixl.com" in h for h in e["hrefs"]))}
                     for s, v in inv["sections"].items()},
        "pagesCount": len(inv["pages"]),
        "pagesWithIxlLinkCount": sum(1 for p in inv["pages"].values() if any("ixl.com" in str(h) for h in p["links"])),
        "errorsCount": len(inv["errors"]),
    }


def latest_snapshot() -> Optional[str]:
    c = glob.glob(os.path.join(GRADEBOOK_DIR, "snapshot-ALL-*.json"))
    return max(c, key=os.path.getmtime) if c else None


def main(argv=None) -> int:
    p = argparse.ArgumentParser(description="READ-ONLY Schoology make-up inventory.")
    p.add_argument("--section", default="ALL")
    p.add_argument("--snapshot", default=None)
    p.add_argument("--out", default=None)
    p.add_argument("--no-tree", action="store_true", help="skip the Q2 materials scan for 'Make-up:' pages")
    p.add_argument("--port", type=int, default=DEFAULT_PORT)
    a = p.parse_args(argv)
    sec = str(a.section).upper()
    sections = list(COURSES) if sec == "ALL" else [sec]
    if any(s not in COURSES for s in sections):
        print(json.dumps({"ok": False, "mode": "inventory", "error": "invalid_section"}))
        return 2
    snap_path = a.snapshot or latest_snapshot()
    if not snap_path or not os.path.exists(snap_path):
        print(json.dumps({"ok": False, "mode": "inventory", "error": "snapshot_missing"}))
        return 2
    with open(snap_path, "r", encoding="utf-8") as f:
        snapshot = json.load(f)
    try:
        reader = CdpReader(a.port)
    except InventoryError as e:
        print(json.dumps({"ok": False, "mode": "inventory", "error": e.code}))
        return 2
    try:
        inv = build_inventory(reader.read, snapshot, sections, tree=not a.no_tree)
    except InventoryError as e:
        print(json.dumps({"ok": False, "mode": "inventory", "error": e.code}))
        return 2
    finally:
        reader.close()
    inv["snapshot"] = os.path.basename(snap_path)
    out = os.path.abspath(a.out or os.path.join(LINT_DIR, f"inventory-{datetime.now().strftime('%Y-%m-%d-%H%M%S')}.json"))
    os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(inv, f, indent=1)
    print(json.dumps(summary(inv, out)))
    return 0 if not inv["errors"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
