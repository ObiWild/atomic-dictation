#!/usr/bin/env python3
"""Sync offline MP3 audio files and perform safe GC for Atomic Dictation V5.

Works identically from local `v5/` or a cloned GitHub Pages repo root.

Usage:
  python3 scripts/sync_audio.py --dry-run
  python3 scripts/sync_audio.py --gc-only [--keep-json /tmp/keep.json]
  python3 scripts/sync_audio.py [--keep-json /tmp/keep.json]

Optional `--keep-json` format (keep OUTSIDE the repo to stay Zero-PII!):
  {
    "words": ["Wecker", "postpone", ...],
    "sentences": ["Den Wecker stellen.", ...]
  }
"""
from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DATA_FILE = ROOT / "data" / "sentences.json"
AUDIO_DIR = ROOT / "audio"
MANIFEST_FILE = AUDIO_DIR / "manifest.json"

EDGE_VOICES = {
    "en": "en-US-JennyNeural",
    "ja": "ja-JP-NanamiNeural",
    "de": "de-DE-KatjaNeural",
}


def sha1_filename(text: str) -> str:
    return hashlib.sha1(text.encode("utf-8")).hexdigest()[:12] + ".mp3"


def spoken_text_for_vocab(lang: str, word: str, pos: str) -> str:
    """For German nouns without leading article, speak with der/die/das."""
    clean = str(word or "").strip()
    if lang != "de" or not clean:
        return clean
    if re.match(r"^(der|die|das)\s+", clean, re.IGNORECASE):
        return clean
    p = str(pos or "").strip().lower()
    if p in ("m.", "m", "n.(m)") or p.startswith("mask"):
        return f"der {clean}"
    if p in ("f.", "f") or p.startswith("fem"):
        return f"die {clean}"
    if p in ("n.", "n") or p.startswith("neut"):
        return f"das {clean}"
    return clean


def load_keep_keys(keep_path: Path | None) -> set[str]:
    if not keep_path or not keep_path.exists():
        return set()
    data = json.loads(keep_path.read_text(encoding="utf-8"))
    keys: set[str] = set()
    for field in ("words", "sentences"):
        for item in data.get(field, []) or []:
            txt = str(item or "").strip()
            if txt:
                keys.add(txt)
    return keys


def collect_required(sentences: dict, keep_keys: set[str], old_manifest: dict[str, str]):
    """Return (required_keys -> (lang, spoken_text), kept_existing_keys)."""
    required: dict[str, tuple[str, str]] = {}
    for lang in ("en", "ja", "de"):
        for s in sentences.get(lang, []):
            sent_text = str(s.get("text", "")).strip()
            if sent_text:
                required[sent_text] = (lang, sent_text)
            for v in s.get("vocab", []):
                w = str(v.get("word", "")).strip()
                if w:
                    required[w] = (lang, spoken_text_for_vocab(lang, w, v.get("pos", "")))

    # Extra unmastered words/sentences to preserve during GC if already in manifest
    preserved: set[str] = set()
    for k in keep_keys:
        if k in old_manifest and (AUDIO_DIR / old_manifest[k]).exists():
            preserved.add(k)
    return required, preserved


async def synthesize_batch(missing: list[tuple[str, str, str, Path]]) -> None:
    try:
        import edge_tts  # type: ignore
    except ImportError as exc:
        raise SystemExit(
            "Missing package 'edge-tts'. Install it with: pip install edge-tts"
        ) from exc

    sem = asyncio.Semaphore(4)

    async def one(key: str, lang: str, spoken: str, out_path: Path) -> None:
        voice = EDGE_VOICES[lang]
        async with sem:
            for attempt in range(3):
                try:
                    comm = edge_tts.Communicate(spoken, voice)
                    await comm.save(str(out_path))
                    if out_path.exists() and out_path.stat().st_size > 0:
                        return
                except Exception as err:
                    if attempt == 2:
                        raise RuntimeError(f"Failed TTS for {key!r} ({lang}): {err}") from err
                    await asyncio.sleep(1.5 * (attempt + 1))

    await asyncio.gather(*(one(*item) for item in missing))


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync & GC offline MP3 audio for Atomic Dictation V5")
    parser.add_argument("--dry-run", action="store_true", help="Report missing audio and orphan MP3s without writing")
    parser.add_argument("--gc-only", action="store_true", help="Only remove orphaned MP3s and rebuild manifest")
    parser.add_argument("--keep-json", type=Path, default=None, help="JSON file of unmastered words/sentences to keep")
    args = parser.parse_args()

    if not DATA_FILE.exists():
        raise SystemExit(f"Missing sentences file: {DATA_FILE}")

    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    sentences = json.loads(DATA_FILE.read_text(encoding="utf-8"))
    old_manifest = json.loads(MANIFEST_FILE.read_text(encoding="utf-8")) if MANIFEST_FILE.exists() else {}
    keep_keys = load_keep_keys(args.keep_json)

    required, preserved = collect_required(sentences, keep_keys, old_manifest)

    new_manifest: dict[str, str] = {}
    missing: list[tuple[str, str, str, Path]] = []

    for key, (lang, spoken) in sorted(required.items()):
        fname = old_manifest.get(key) or sha1_filename(key)
        fpath = AUDIO_DIR / fname
        if fpath.exists() and fpath.stat().st_size > 0:
            new_manifest[key] = fname
        else:
            missing.append((key, lang, spoken, fpath))

    for key in sorted(preserved):
        if key not in new_manifest:
            new_manifest[key] = old_manifest[key]

    referenced_files = set(new_manifest.values()) | {p.name for _, _, _, p in missing}
    disk_mp3s = {p.name for p in AUDIO_DIR.glob("*.mp3")}
    orphans = sorted(disk_mp3s - referenced_files)

    print(f"Required keys: {len(required)} | Preserved extra keys: {len(preserved)}")
    print(f"Missing MP3s to generate: {len(missing)} | Orphan MP3s to remove: {len(orphans)}")

    if args.dry_run:
        for key, lang, spoken, _ in missing[:15]:
            print(f"  MISSING [{lang}]: {key!r} (spoken: {spoken!r})")
        for fname in orphans[:15]:
            print(f"  ORPHAN: {fname}")
        return

    if not args.gc_only and missing:
        print(f"Generating {len(missing)} MP3 files via edge-tts...")
        asyncio.run(synthesize_batch(missing))
        for key, _, _, fpath in missing:
            new_manifest[key] = fpath.name
        print(f"Generated {len(missing)} MP3 files.")

    removed = 0
    for fname in orphans:
        p = AUDIO_DIR / fname
        if p.exists():
            p.unlink()
            removed += 1

    # Write clean sorted manifest
    sorted_manifest = {k: new_manifest[k] for k in sorted(new_manifest)}
    MANIFEST_FILE.write_text(
        json.dumps(sorted_manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Updated manifest: {len(sorted_manifest)} entries | Removed {removed} orphan MP3s.")


if __name__ == "__main__":
    main()
