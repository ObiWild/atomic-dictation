#!/usr/bin/env python3
"""Portable verification suite for the deployed Atomic Dictation V5 repo."""
from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FAILURES: list[str] = []


def ok(msg: str) -> None:
    print(f"PASS: {msg}")


def fail(msg: str) -> None:
    print(f"FAIL: {msg}")
    FAILURES.append(msg)


def check_js_syntax(path: Path) -> None:
    if not path.exists():
        fail(f"Missing JS file: {path}")
        return
    res = subprocess.run(["node", "--check", str(path)], capture_output=True, text=True)
    if res.returncode == 0:
        ok(f"node --check {path.relative_to(ROOT)}")
    else:
        fail(f"node --check {path.relative_to(ROOT)}: {res.stderr.strip()}")


def audit_pii_and_cdn() -> None:
    forbidden_pii = ["AKfycbyJJkq5", "INITIAL_SYNCED_DATA", "atomic_dictation_state_v1"]
    text_exts = {".html", ".js", ".css", ".json", ".webmanifest", ".svg", ".md"}
    pii_hits = []
    for f in ROOT.rglob("*"):
        if not f.is_file() or ".git" in f.parts or f.suffix.lower() not in text_exts:
            continue
        # Skip self-reference inside this verify script
        if f == Path(__file__).resolve():
            continue
        txt = f.read_text(encoding="utf-8", errors="ignore")
        for pat in forbidden_pii:
            if pat in txt:
                pii_hits.append(f"{f.relative_to(ROOT)} contains {pat!r}")
    if pii_hits:
        fail("Zero-PII audit failed:\n  " + "\n  ".join(pii_hits))
    else:
        ok("Zero-PII audit passed")

    forbidden_cdn = ["cdn.tailwindcss.com", "cdn.jsdelivr.net", "fonts.googleapis.com", "fonts.gstatic.com"]
    cdn_hits = []
    for rel in ("index.html", "styles.css"):
        target = ROOT / rel
        if not target.exists():
            fail(f"Missing file: {rel}")
            continue
        txt = target.read_text(encoding="utf-8")
        for pat in forbidden_cdn:
            if pat in txt:
                cdn_hits.append(f"{rel} contains {pat!r}")
    if cdn_hits:
        fail("Zero-CDN audit failed:\n  " + "\n  ".join(cdn_hits))
    else:
        ok("Zero-CDN audit passed")


def has_form_in_text(text: str, form: str, lang: str) -> bool:
    parts = [p.strip() for p in re.split(r"\s*\.\.\.\s*", str(form or "").strip()) if p.strip()]
    if not parts:
        return False
    cursor = 0
    for part in parts:
        if lang == "ja":
            idx = text.find(part, cursor)
            if idx < 0:
                return False
            cursor = idx + len(part)
        else:
            m = re.search(r"(?<!\w)" + re.escape(part) + r"(?!\w)", text[cursor:])
            if not m:
                return False
            cursor += m.end()
    return True


def audit_audio() -> None:
    sentences_file = ROOT / "data" / "sentences.json"
    manifest_file = ROOT / "audio" / "manifest.json"
    if not sentences_file.exists() or not manifest_file.exists():
        fail("Missing data/sentences.json or audio/manifest.json")
        return

    sentences = json.loads(sentences_file.read_text(encoding="utf-8"))
    manifest = json.loads(manifest_file.read_text(encoding="utf-8"))

    total_sent = 0
    missing = []
    bad_forms = []
    for lang in ("en", "ja", "de"):
        for s in sentences.get(lang, []):
            total_sent += 1
            for key in [s["text"]] + [v["word"] for v in s.get("vocab", [])]:
                fname = manifest.get(key)
                fpath = (ROOT / "audio" / fname) if fname else None
                if not fpath or not fpath.exists() or fpath.stat().st_size == 0:
                    missing.append(f"{lang}:{key}")
            for v in s.get("vocab", []):
                form = str(v.get("form") or "").strip()
                if form and not has_form_in_text(s["text"], form, lang):
                    bad_forms.append(f"{lang}:{v['word']} form={form!r} not in {s['text']!r}")

    if not missing:
        ok(f"Audio coverage: {total_sent} sentences, {len(manifest)} manifest entries, 0 missing MP3s")
    else:
        fail(f"Audio coverage failed ({len(missing)} missing): {missing[:10]}")

    if not bad_forms:
        ok("Vocab form consistency passed")
    else:
        fail(f"Vocab form consistency failed ({len(bad_forms)}): {bad_forms[:10]}")


def run_unit_tests() -> None:
    test_js = ROOT / "scripts" / "test_logic.js"
    res = subprocess.run(["node", str(test_js)], capture_output=True, text=True)
    print(res.stdout.rstrip())
    if res.stderr:
        print(res.stderr.rstrip())
    if res.returncode == 0:
        ok("Unit tests passed")
    else:
        fail("Unit tests failed")


def main() -> None:
    check_js_syntax(ROOT / "app.js")
    check_js_syntax(ROOT / "sw.js")
    audit_pii_and_cdn()
    audit_audio()
    run_unit_tests()

    print("\n" + "=" * 48)
    if FAILURES:
        print(f"REPO VERIFICATION FAILED ({len(FAILURES)} issue(s))")
        sys.exit(1)
    print("ALL REPO VERIFICATION CHECKS PASSED (0 failures)")


if __name__ == "__main__":
    main()
