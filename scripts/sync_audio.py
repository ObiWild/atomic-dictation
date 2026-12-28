#!/usr/bin/env python3
"""Sync offline MP3 audio files and perform safe GC for Atomic Dictation V5.

Works identically from local `v5/` or a cloned GitHub Pages repo root.

Usage:
  python3 scripts/sync_audio.py --dry-run
  python3 scripts/sync_audio.py --dry-run --force-lang de --vocab-only
  python3 scripts/sync_audio.py --gc-only [--keep-json /tmp/keep.json]
  python3 scripts/sync_audio.py [--keep-json /tmp/keep.json] [--force-lang de] [--vocab-only]

Optional `--keep-json` format (keep OUTSIDE the repo to stay Zero-PII!):
  Legacy string items (preserved if already present on disk):
    {
      "words": ["Wecker", "postpone"],
      "sentences": ["Den Wecker stellen."]
    }
  Rich object items (guaranteed synthesized if missing OR forced via --force-lang):
    {
      "words": [{"word": "Salz", "lang": "de", "pos": "n."}],
      "sentences": [{"text": "Den Wecker stellen.", "lang": "de"}]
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


def load_keep_data(keep_path: Path | None) -> tuple[set[str], dict[str, tuple[str, str, bool]]]:
    """Return (plain_keep_keys, rich_required -> (lang, spoken_text, is_vocab))."""
    if not keep_path or not keep_path.exists():
        return set(), {}
    data = json.loads(keep_path.read_text(encoding="utf-8"))
    plain_keys: set[str] = set()
    rich_targets: dict[str, tuple[str, str, bool]] = {}

    for item in data.get("words", []) or []:
        if isinstance(item, dict):
            w = str(item.get("word", "")).strip()
            lang = str(item.get("lang", "")).strip()
            pos = str(item.get("pos", "")).strip()
            if w and lang in EDGE_VOICES:
                rich_targets[w] = (lang, spoken_text_for_vocab(lang, w, pos), True)
            elif w:
                plain_keys.add(w)
        else:
            txt = str(item or "").strip()
            if txt:
                plain_keys.add(txt)

    for item in data.get("sentences", []) or []:
        if isinstance(item, dict):
            s = str(item.get("text", "")).strip()
            lang = str(item.get("lang", "")).strip()
            if s and lang in EDGE_VOICES:
                rich_targets[s] = (lang, s, False)
            elif s:
                plain_keys.add(s)
        else:
            txt = str(item or "").strip()
            if txt:
                plain_keys.add(txt)

    return plain_keys, rich_targets


def collect_required(
    sentences: dict,
    plain_keep_keys: set[str],
    rich_targets: dict[str, tuple[str, str, bool]],
    old_manifest: dict[str, str],
) -> tuple[dict[str, tuple[str, str, bool]], set[str]]:
    """Return (required_keys -> (lang, spoken_text, is_vocab), preserved_existing_keys)."""
    required: dict[str, tuple[str, str, bool]] = {}
    for lang in ("en", "ja", "de"):
        for s in sentences.get(lang, []):
            sent_text = str(s.get("text", "")).strip()
            if sent_text:
                required[sent_text] = (lang, sent_text, False)
            for v in s.get("vocab", []):
                w = str(v.get("word", "")).strip()
                if w:
                    required[w] = (lang, spoken_text_for_vocab(lang, w, v.get("pos", "")), True)

    # Rich keep-json entries with language info are guaranteed synthesized / eligible for --force-lang
    for key, val in rich_targets.items():
        if key not in required:
            required[key] = val

    # Plain keep-json string entries are preserved during GC if already on disk
    preserved: set[str] = set()
    for k in plain_keep_keys:
        if k not in required and k in old_manifest and (AUDIO_DIR / old_manifest[k]).exists():
            preserved.add(k)
    return required, preserved


def parse_force_langs(raw_list: list[str] | None) -> set[str]:
    if not raw_list:
        return set()
    langs: set[str] = set()
    for entry in raw_list:
        for part in str(entry).split(","):
            p = part.strip().lower()
            if not p:
                continue
            if p == "all":
                return set(EDGE_VOICES.keys())
            if p not in EDGE_VOICES:
                raise SystemExit(f"Unsupported --force-lang value: {p!r} (choose en, ja, de, or all)")
            langs.add(p)
    return langs


async def synthesize_batch(targets: list[tuple[str, str, str, Path]]) -> None:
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

    await asyncio.gather(*(one(*item) for item in targets))


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync & GC offline MP3 audio for Atomic Dictation V5")
    parser.add_argument("--dry-run", action="store_true", help="Report missing/forced audio and orphan MP3s without writing")
    parser.add_argument("--gc-only", action="store_true", help="Only remove orphaned MP3s and rebuild manifest")
    parser.add_argument("--keep-json", type=Path, default=None, help="JSON file of unmastered words/sentences to keep")
    parser.add_argument("--force-lang", action="append", default=[], help="Force re-synthesize MP3s for language(s): en, ja, de, or all")
    parser.add_argument("--vocab-only", action="store_true", help="With --force-lang, only force-regenerate vocab word MP3s")
    args = parser.parse_args()

    if not DATA_FILE.exists():
        raise SystemExit(f"Missing sentences file: {DATA_FILE}")

    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    sentences = json.loads(DATA_FILE.read_text(encoding="utf-8"))
    old_manifest = json.loads(MANIFEST_FILE.read_text(encoding="utf-8")) if MANIFEST_FILE.exists() else {}
    plain_keep_keys, rich_targets = load_keep_data(args.keep_json)
    force_langs = parse_force_langs(args.force_lang)

    required, preserved = collect_required(sentences, plain_keep_keys, rich_targets, old_manifest)

    new_manifest: dict[str, str] = {}
    to_generate: list[tuple[str, str, str, Path]] = []
    forced_count = 0

    for key, (lang, spoken, is_vocab) in sorted(required.items()):
        fname = old_manifest.get(key) or sha1_filename(key)
        fpath = AUDIO_DIR / fname
        exists_ok = fpath.exists() and fpath.stat().st_size > 0
        should_force = (lang in force_langs) and (not args.vocab_only or is_vocab)

        if exists_ok and not should_force:
            new_manifest[key] = fname
        else:
            if exists_ok and should_force:
                forced_count += 1
            to_generate.append((key, lang, spoken, fpath))

    for key in sorted(preserved):
        if key not in new_manifest:
            new_manifest[key] = old_manifest[key]

    referenced_files = set(new_manifest.values()) | {p.name for _, _, _, p in to_generate}
    disk_mp3s = {p.name for p in AUDIO_DIR.glob("*.mp3")}
    orphans = sorted(disk_mp3s - referenced_files)

    print(f"Required keys: {len(required)} | Preserved extra keys: {len(preserved)}")
    print(f"Missing/Forced MP3s to generate: {len(to_generate)} (forced: {forced_count}) | Orphan MP3s to remove: {len(orphans)}")

    if args.dry_run:
        for key, lang, spoken, _ in to_generate[:25]:
            print(f"  GEN [{lang}]: {key!r} (spoken: {spoken!r})")
        if len(to_generate) > 25:
            print(f"  ... and {len(to_generate) - 25} more")
        for fname in orphans[:15]:
            print(f"  ORPHAN: {fname}")
        return

    if not args.gc_only and to_generate:
        print(f"Generating {len(to_generate)} MP3 files via edge-tts...")
        asyncio.run(synthesize_batch(to_generate))
        for key, _, _, fpath in to_generate:
            new_manifest[key] = fpath.name
        print(f"Generated {len(to_generate)} MP3 files.")

    removed = 0
    for fname in orphans:
        p = AUDIO_DIR / fname
        if p.exists():
            p.unlink()
            removed += 1

    sorted_manifest = {k: new_manifest[k] for k in sorted(new_manifest)}
    MANIFEST_FILE.write_text(
        json.dumps(sorted_manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    print(f"Updated manifest: {len(sorted_manifest)} entries | Removed {removed} orphan MP3s.")


if __name__ == "__main__":
    main()
