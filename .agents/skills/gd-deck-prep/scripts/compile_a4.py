#!/usr/bin/env python3
"""Compile local-prep/<deck-id>/a4-sheet.yaml into a single-sided A4 Markdown sheet.

Physically excludes practiceScript, preserves static sourceCatalog[].tag codes,
and renders a filtered External Reference Legend at the bottom containing only
the external tags actually cited by the selected A4 cards.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path

import yaml

from validate_deck import count_words, validate_deck


def compile_a4(deck_dir: Path, output_path: Path | None = None) -> tuple[Path, dict]:
    errors, _ = validate_deck(deck_dir)
    if errors:
        raise ValueError("Deck failed hard-gate validation:\n" + "\n".join(f" - {e}" for e in errors))

    a4_path = deck_dir / "a4-sheet.yaml"
    if not a4_path.is_file():
        raise FileNotFoundError(f"Missing {a4_path}")

    deck = yaml.safe_load((deck_dir / "deck.yaml").read_text(encoding="utf-8"))
    a4 = yaml.safe_load(a4_path.read_text(encoding="utf-8"))
    scenarios = [
        yaml.safe_load(p.read_text(encoding="utf-8"))
        for p in sorted((deck_dir / "scenarios").glob("*.yaml"))
    ]

    cards_by_id = {c["id"]: c for sc in scenarios for c in sc["speakingCards"]}
    catalog_by_id = {entry["id"]: entry for entry in deck["sourceCatalog"]}

    packet_entries = [e for e in deck["sourceCatalog"] if e["kind"] != "external"]
    packet_key = " · ".join(f"**[{e['tag']}]** {e['label']}" for e in packet_entries)

    lines: list[str] = [f"# {a4['title']}", ""]
    if a4.get("notesPolicy"):
        lines.extend([f"> {a4['notesPolicy']}", ""])
    if packet_key:
        lines.extend([f"**Packet Key**: {packet_key}", ""])

    used_external_ids: set[str] = set()
    selected_count = 0

    for sec in a4["sections"]:
        lines.append(f"## {sec['title']}")
        lines.append("")
        for cid in sec["speakingCardIds"]:
            selected_count += 1
            card = cards_by_id[cid]
            for sref in card["sourceRefs"]:
                if catalog_by_id[sref]["kind"] == "external":
                    used_external_ids.add(sref)

            lines.append(f"- **[{cid}]** (`{card['moveType']}`) `{card['whenToUse']}`")
            for bullet in card["examOutline"]:
                lines.append(f"  - {bullet}")
        lines.append("")

    used_externals = sorted(
        (catalog_by_id[eid] for eid in used_external_ids),
        key=lambda e: int(e["tag"]),
    )
    if used_externals:
        lines.append("## External Reference Legend")
        lines.append("")
        for ext in used_externals:
            lines.append(f"- **[{ext['tag']}]** {ext['a4Legend']}")
        lines.append("")

    body_words = sum(count_words(ln) for ln in lines)
    ext_tags_summary = [f"[{e['tag']}]" for e in used_externals]
    lines.extend(
        [
            "---",
            (
                f"*Selected cards: {selected_count}/{len(cards_by_id)} | "
                f"External legend entries: {len(used_externals)} ({', '.join(ext_tags_summary) or 'none'}) | "
                f"Total A4 words: {body_words}*"
            ),
        ]
    )

    out = output_path or (deck_dir / "a4-preview.md")
    out.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return out, {
        "selectedCards": selected_count,
        "totalDeckCards": len(cards_by_id),
        "externalLegendTags": ext_tags_summary,
        "totalA4Words": body_words,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Compile single-sided A4 sheet from a4-sheet.yaml.")
    parser.add_argument("deck_dir", type=Path, help="Path to local-prep/<deck-id> directory")
    parser.add_argument("--output", type=Path, default=None, help="Optional output markdown path")
    args = parser.parse_args()

    try:
        out_path, summary = compile_a4(args.deck_dir.resolve(), args.output)
    except Exception as exc:  # noqa: BLE001
        print(f"A4 COMPILATION FAILED: {exc}", file=sys.stderr)
        sys.exit(1)

    print(f"Compiled {out_path}: {summary}")


if __name__ == "__main__":
    main()
