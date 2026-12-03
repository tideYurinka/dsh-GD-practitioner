#!/usr/bin/env python3
"""Deterministic Scenario Deck validator + non-blocking Orchestrator telemetry.

Enforces ONLY hard structural, language, citation, anti-verbatim, and <=150s ceiling
gates as blocking errors. Word counts, outline line counts, and deck ratios are
reported as soft reference statistics for Orchestrator judgment.
"""

from __future__ import annotations

import argparse
import json
import re
import sys
from collections import Counter
from pathlib import Path
from typing import Any

import yaml

CJK_RE = re.compile(r"[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]")
FIRST_PERSON_RE = re.compile(r"\b(i|my|me|mine|myself|we|our|ours|ourselves)\b", re.IGNORECASE)
LOWER_US_RE = re.compile(r"\bus\b")
EM_DASH_RE = re.compile(r"(?:\u2014|--)")
WORD_RE = re.compile(r"[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*")
SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")
STAGE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]*$")
MOVE_TYPE_RE = re.compile(r"^[a-z][a-z0-9_]{1,31}$")
WHEN_TO_USE_RE = re.compile(r"^@\s+[^\r\n]+\s*(?:→|->)\s*\[[^\]\s]{1,4}\]\s+[^\r\n]+$")
PACKET_TAG_RE = re.compile(r"^[A-Z]{1,4}$")
EXTERNAL_TAG_RE = re.compile(r"^[1-9][0-9]*$")
INLINE_TAG_RE = re.compile(r"\[([A-Z]{1,4}|[1-9][0-9]*)\]")
ASK_LINE_RE = re.compile(r"^\s*(?:=>|->)?\s*Ask\b", re.IGNORECASE)

ALLOWED_SOURCE_KINDS = {"main", "assigned_source", "peer_source", "external"}
ALLOWED_PERSPECTIVES = {"core", "peer", "cross", "open"}

DECK_ALLOWED_KEYS = {
    "id",
    "title",
    "cardLanguage",
    "strictExamLanguage",
    "focusSourceId",
    "notes",
    "stages",
    "rubric",
    "sourceCatalog",
}
STAGE_ALLOWED_KEYS = {"id", "label", "targetDurationMinutes", "description"}
RUBRIC_ALLOWED_KEYS = {"maxTotalScore", "dimensions"}
RUBRIC_DIM_KEYS = {"key", "label", "maxScore", "band5Summary"}
SOURCE_ENTRY_KEYS = {
    "id",
    "tag",
    "kind",
    "label",
    "spokenCitation",
    "a4Legend",
    "verificationNote",
}
SCENARIO_ALLOWED_KEYS = {
    "id",
    "order",
    "title",
    "stage",
    "sourcePerspective",
    "sourceRefs",
    "likelihood",
    "likelihoodReason",
    "background",
    "priorTurns",
    "latestTurn",
    "speakingCards",
}
SPEAKING_CARD_KEYS = {
    "id",
    "moveType",
    "whenToUse",
    "sourceRefs",
    "examOutline",
    "practiceScript",
}
PRACTICE_SCRIPT_KEYS = {"text", "estimatedSeconds"}
A4_ALLOWED_KEYS = {"deckId", "title", "notesPolicy", "sections"}
A4_SECTION_KEYS = {"id", "title", "speakingCardIds"}


def count_words(text: str) -> int:
    return len(WORD_RE.findall(text))


def is_strict_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool)


def check_exact_keys(
    obj: Any,
    path: str,
    required: set[str],
    allowed: set[str],
    errors: list[str],
) -> bool:
    if not isinstance(obj, dict):
        errors.append(f"{path}: expected mapping/object, got {type(obj).__name__}")
        return False
    missing = sorted(required - set(obj.keys()))
    extra = sorted(set(obj.keys()) - allowed)
    if missing:
        errors.append(f"{path}: missing required key(s): {', '.join(missing)}")
    if extra:
        errors.append(f"{path}: unexpected/deprecated key(s): {', '.join(extra)}")
    return not missing


def check_no_cjk(obj: Any, path: str, errors: list[str]) -> None:
    if isinstance(obj, str):
        m = CJK_RE.search(obj)
        if m:
            errors.append(f"{path}: contains CJK character {m.group(0)!r} in {obj!r}")
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            check_no_cjk(item, f"{path}[{idx}]", errors)
    elif isinstance(obj, dict):
        for k, v in obj.items():
            check_no_cjk(str(k), f"{path}.{k}(key)", errors)
            check_no_cjk(v, f"{path}.{k}", errors)


def has_first_person(text: str) -> str | None:
    m = FIRST_PERSON_RE.search(text)
    if m:
        return m.group(0)
    m_us = LOWER_US_RE.search(text)
    if m_us:
        return m_us.group(0)
    return None


def validate_deck(deck_dir: Path) -> tuple[list[str], dict[str, Any]]:
    errors: list[str] = []
    stats: dict[str, Any] = {}

    deck_path = deck_dir / "deck.yaml"
    if not deck_path.is_file():
        return [f"Missing {deck_path}"], stats

    try:
        deck = yaml.safe_load(deck_path.read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        return [f"{deck_path}: YAML parse error: {exc}"], stats

    check_exact_keys(
        deck,
        "deck.yaml",
        {"id", "title", "cardLanguage", "strictExamLanguage", "stages", "rubric", "sourceCatalog"},
        DECK_ALLOWED_KEYS,
        errors,
    )
    if not isinstance(deck, dict):
        return errors, stats

    deck_id = deck.get("id")
    if not isinstance(deck_id, str) or not SLUG_RE.match(deck_id):
        errors.append(f"deck.yaml.id: invalid slug {deck_id!r}")

    strict_en = deck.get("cardLanguage") == "en" and deck.get("strictExamLanguage") is True
    if not isinstance(deck.get("strictExamLanguage"), bool):
        errors.append("deck.yaml.strictExamLanguage: must be boolean")
    if strict_en:
        check_no_cjk(deck, "deck.yaml", errors)

    stage_ids: set[str] = set()
    stages = deck.get("stages")
    if not isinstance(stages, list) or not stages:
        errors.append("deck.yaml.stages: must be a non-empty list")
    else:
        for idx, st in enumerate(stages):
            spath = f"deck.yaml.stages[{idx}]"
            if check_exact_keys(st, spath, {"id", "label", "description"}, STAGE_ALLOWED_KEYS, errors):
                sid = st["id"]
                if not isinstance(sid, str) or not STAGE_ID_RE.match(sid):
                    errors.append(f"{spath}.id: invalid stage id {sid!r}")
                elif sid in stage_ids:
                    errors.append(f"{spath}.id: duplicate stage id {sid!r}")
                stage_ids.add(sid)

    rubric = deck.get("rubric")
    if check_exact_keys(rubric, "deck.yaml.rubric", {"maxTotalScore", "dimensions"}, RUBRIC_ALLOWED_KEYS, errors):
        if not is_strict_int(rubric["maxTotalScore"]) or rubric["maxTotalScore"] < 1:
            errors.append("deck.yaml.rubric.maxTotalScore: must be positive integer")
        dims = rubric.get("dimensions")
        if not isinstance(dims, list) or not dims:
            errors.append("deck.yaml.rubric.dimensions: must be non-empty list")
        else:
            for idx, d in enumerate(dims):
                check_exact_keys(
                    d,
                    f"deck.yaml.rubric.dimensions[{idx}]",
                    RUBRIC_DIM_KEYS,
                    RUBRIC_DIM_KEYS,
                    errors,
                )

    catalog = deck.get("sourceCatalog")
    catalog_by_id: dict[str, dict[str, Any]] = {}
    catalog_by_tag: dict[str, dict[str, Any]] = {}
    external_ids: set[str] = set()

    if not isinstance(catalog, list) or not catalog:
        errors.append("deck.yaml.sourceCatalog: must be a non-empty list")
    else:
        for idx, entry in enumerate(catalog):
            epath = f"deck.yaml.sourceCatalog[{idx}]"
            if not check_exact_keys(
                entry,
                epath,
                {"id", "tag", "kind", "label"},
                SOURCE_ENTRY_KEYS,
                errors,
            ):
                continue
            cid = entry["id"]
            tag = entry["tag"]
            kind = entry["kind"]

            if not isinstance(cid, str) or not SLUG_RE.match(cid):
                errors.append(f"{epath}.id: invalid slug {cid!r}")
            elif cid in catalog_by_id:
                errors.append(f"{epath}.id: duplicate source id {cid!r}")

            if kind not in ALLOWED_SOURCE_KINDS:
                errors.append(f"{epath}.kind: invalid kind {kind!r}")

            if not isinstance(tag, str) or not tag:
                errors.append(f"{epath}.tag: must be non-empty string")
            else:
                if kind == "external":
                    if not EXTERNAL_TAG_RE.match(tag):
                        errors.append(f"{epath}.tag: external source tag must be positive integer string, got {tag!r}")
                else:
                    if not PACKET_TAG_RE.match(tag):
                        errors.append(f"{epath}.tag: packet source tag must be uppercase letter code, got {tag!r}")
                if tag in catalog_by_tag:
                    errors.append(f"{epath}.tag: duplicate tag {tag!r}")
                catalog_by_tag[tag] = entry

            if kind == "external":
                external_ids.add(cid)
                for req_field in ("spokenCitation", "a4Legend", "verificationNote"):
                    val = entry.get(req_field)
                    if not isinstance(val, str) or not val.strip():
                        errors.append(f"{epath}.{req_field}: required non-empty string for external reference")

            catalog_by_id[cid] = entry

    focus_id = deck.get("focusSourceId")
    if focus_id is not None:
        if focus_id not in catalog_by_id:
            errors.append(f"deck.yaml.focusSourceId: {focus_id!r} not found in sourceCatalog")
        elif catalog_by_id[focus_id].get("kind") != "assigned_source":
            errors.append(
                f"deck.yaml.focusSourceId: {focus_id!r} must have kind='assigned_source', "
                f"got {catalog_by_id[focus_id].get('kind')!r}"
            )

    scenarios_dir = deck_dir / "scenarios"
    scenario_files = sorted(scenarios_dir.glob("*.yaml")) if scenarios_dir.is_dir() else []
    if not scenario_files:
        errors.append(f"No scenario YAML files found in {scenarios_dir}")

    seen_scenario_ids: set[str] = set()
    seen_speaking_ids: set[str] = set()
    orders: list[int] = []
    stage_persp_counts: Counter[str] = Counter()
    move_type_counts: Counter[str] = Counter()
    script_words: list[int] = []
    script_seconds: list[int] = []
    wtu_words: list[int] = []
    outline_line_counts: list[int] = []
    outline_line_words: list[int] = []
    total_speaking = 0
    external_speaking = 0

    for sf in scenario_files:
        prefix = sf.name
        try:
            sc = yaml.safe_load(sf.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{prefix}: YAML parse error: {exc}")
            continue

        if strict_en:
            check_no_cjk(sc, prefix, errors)

        if not check_exact_keys(
            sc,
            prefix,
            {
                "id",
                "order",
                "title",
                "stage",
                "sourcePerspective",
                "likelihood",
                "background",
                "latestTurn",
                "speakingCards",
            },
            SCENARIO_ALLOWED_KEYS,
            errors,
        ):
            continue

        sid = sc["id"]
        if not isinstance(sid, str) or not SLUG_RE.match(sid):
            errors.append(f"{prefix}.id: invalid slug {sid!r}")
        elif sid in seen_scenario_ids:
            errors.append(f"{prefix}.id: duplicate scenario id {sid!r}")
        seen_scenario_ids.add(sid)

        order = sc["order"]
        if not is_strict_int(order) or order < 1:
            errors.append(f"{prefix}.order: must be integer >= 1, got {order!r}")
        else:
            orders.append(order)

        stage = sc["stage"]
        persp = sc["sourcePerspective"]
        if stage_ids and stage not in stage_ids:
            errors.append(f"{prefix}.stage: {stage!r} not defined in deck.yaml.stages")
        if persp not in ALLOWED_PERSPECTIVES:
            errors.append(f"{prefix}.sourcePerspective: invalid {persp!r}")
        if stage == "stage1" and persp not in {"core", "peer", "cross"}:
            errors.append(f"{prefix}: stage1 expects sourcePerspective in core|peer|cross, got {persp!r}")
        if stage == "stage2" and persp not in {"open", "cross"}:
            errors.append(f"{prefix}: stage2 expects sourcePerspective in open|cross, got {persp!r}")
        stage_persp_counts[f"{stage}:{persp}"] += 1

        lh = sc["likelihood"]
        if not is_strict_int(lh) or not (1 <= lh <= 5):
            errors.append(f"{prefix}.likelihood: must be integer 1..5, got {lh!r}")

        if not isinstance(sc["background"], str) or not sc["background"].strip():
            errors.append(f"{prefix}.background: must be non-empty string")

        for sref in sc.get("sourceRefs") or []:
            if sref not in catalog_by_id:
                errors.append(f"{prefix}.sourceRefs: unknown source id {sref!r}")

        lt = sc["latestTurn"]
        if check_exact_keys(lt, f"{prefix}.latestTurn", {"speaker", "text"}, {"speaker", "text"}, errors):
            if not isinstance(lt["speaker"], str) or not lt["speaker"].strip():
                errors.append(f"{prefix}.latestTurn.speaker: must be non-empty string")
            if not isinstance(lt["text"], str) or not lt["text"].strip():
                errors.append(f"{prefix}.latestTurn.text: must be non-empty string")

        for tidx, pt in enumerate(sc.get("priorTurns") or []):
            tpath = f"{prefix}.priorTurns[{tidx}]"
            if check_exact_keys(pt, tpath, {"speaker", "text"}, {"speaker", "text"}, errors):
                if not isinstance(pt["speaker"], str) or not pt["speaker"].strip():
                    errors.append(f"{tpath}.speaker: must be non-empty string")
                if not isinstance(pt["text"], str) or not pt["text"].strip():
                    errors.append(f"{tpath}.text: must be non-empty string")

        cards = sc["speakingCards"]
        if not isinstance(cards, list) or not cards:
            errors.append(f"{prefix}.speakingCards: must be a non-empty list")
            continue

        sibling_moves: list[str] = []
        sc_has_external = False
        sc_has_pure_packet = False

        for cidx, card in enumerate(cards):
            total_speaking += 1
            cpath = f"{prefix}.speakingCards[{cidx}]({card.get('id') if isinstance(card, dict) else '?'})"
            if not check_exact_keys(card, cpath, SPEAKING_CARD_KEYS, SPEAKING_CARD_KEYS, errors):
                continue

            cid = card["id"]
            if not isinstance(cid, str) or not SLUG_RE.match(cid):
                errors.append(f"{cpath}.id: invalid slug {cid!r}")
            elif cid in seen_speaking_ids:
                errors.append(f"{cpath}.id: duplicate speakingCard id {cid!r}")
            seen_speaking_ids.add(cid)

            mt = card["moveType"]
            if not isinstance(mt, str) or not MOVE_TYPE_RE.match(mt):
                errors.append(f"{cpath}.moveType: must match ^[a-z][a-z0-9_]{{1,31}}$, got {mt!r}")
            else:
                sibling_moves.append(mt)
                move_type_counts[mt] += 1

            wtu = card["whenToUse"]
            if not isinstance(wtu, str) or "\n" in wtu or "\r" in wtu or not WHEN_TO_USE_RE.match(wtu):
                errors.append(
                    f"{cpath}.whenToUse: must be single-line '@ <trigger> → [<sym>] <action>', got {wtu!r}"
                )
            else:
                wtu_words.append(count_words(wtu))
                fp = has_first_person(wtu)
                if fp:
                    errors.append(f"{cpath}.whenToUse: forbidden first-person pronoun {fp!r} in {wtu!r}")

            crefs = card["sourceRefs"]
            card_ref_tags: set[str] = set()
            card_ext_tags: set[str] = set()
            card_uses_external = False
            if not isinstance(crefs, list) or not crefs:
                errors.append(f"{cpath}.sourceRefs: must be a non-empty list")
            else:
                if len(set(crefs)) != len(crefs):
                    errors.append(f"{cpath}.sourceRefs: contains duplicate sourceRefs {crefs!r}")
                for r in crefs:
                    if r not in catalog_by_id:
                        errors.append(f"{cpath}.sourceRefs: unknown source id {r!r}")
                    else:
                        tag_val = catalog_by_id[r]["tag"]
                        card_ref_tags.add(tag_val)
                        if r in external_ids:
                            card_uses_external = True
                            card_ext_tags.add(tag_val)

            if card_uses_external:
                external_speaking += 1
                sc_has_external = True
            else:
                sc_has_pure_packet = True

            outline = card["examOutline"]
            seen_ext_tags_in_outline: set[str] = set()
            if not isinstance(outline, list) or not outline:
                errors.append(f"{cpath}.examOutline: must be a non-empty list of strings")
            else:
                outline_line_counts.append(len(outline))
                for lidx, line in enumerate(outline):
                    lpath = f"{cpath}.examOutline[{lidx}]"
                    if not isinstance(line, str) or not line.strip() or "\n" in line:
                        errors.append(
                            f"{lpath}: must be a single-line quoted string (check unquoted ': '), got {type(line).__name__}: {line!r}"
                        )
                        continue
                    outline_line_words.append(count_words(line))
                    fp = has_first_person(line)
                    if fp:
                        errors.append(f"{lpath}: forbidden first-person pronoun {fp!r} in {line!r}")

                    is_ask = bool(ASK_LINE_RE.match(line))
                    for tag_match in INLINE_TAG_RE.findall(line):
                        if tag_match not in catalog_by_tag:
                            errors.append(f"{lpath}: bracket tag [{tag_match}] not defined in deck.yaml.sourceCatalog")
                            continue
                        target_entry = catalog_by_tag[tag_match]
                        if target_entry["kind"] == "external":
                            seen_ext_tags_in_outline.add(tag_match)
                            if tag_match not in card_ext_tags:
                                errors.append(
                                    f"{lpath}: external tag [{tag_match}] used in examOutline but {target_entry['id']!r} missing from card.sourceRefs"
                                )
                        elif not is_ask and tag_match not in card_ref_tags:
                            errors.append(
                                f"{lpath}: packet tag [{tag_match}] cited on non-Ask line but {target_entry['id']!r} missing from card.sourceRefs"
                            )

                missing_ext_cues = sorted(card_ext_tags - seen_ext_tags_in_outline)
                if missing_ext_cues:
                    errors.append(
                        f"{cpath}.examOutline: card.sourceRefs includes external tag(s) {missing_ext_cues} not shown as [<num>] in examOutline"
                    )

            ps = card["practiceScript"]
            if check_exact_keys(ps, f"{cpath}.practiceScript", PRACTICE_SCRIPT_KEYS, PRACTICE_SCRIPT_KEYS, errors):
                pstext = ps["text"]
                if not isinstance(pstext, str) or not pstext.strip():
                    errors.append(f"{cpath}.practiceScript.text: must be non-empty string")
                else:
                    script_words.append(count_words(pstext))
                    if EM_DASH_RE.search(pstext):
                        errors.append(f"{cpath}.practiceScript.text: forbidden em-dash ('—' or '--') found")

                est = ps["estimatedSeconds"]
                if not is_strict_int(est) or not (1 <= est <= 150):
                    errors.append(f"{cpath}.practiceScript.estimatedSeconds: must be integer 1..150, got {est!r}")
                else:
                    script_seconds.append(est)

        if len(set(sibling_moves)) != len(sibling_moves):
            errors.append(f"{prefix}: sibling speakingCards must have distinct moveType slugs, got {sibling_moves}")

        if sc_has_external and not sc_has_pure_packet:
            errors.append(
                f"{prefix}: violates dual-track fallback rule (contains external-ref card(s) without a pure in-packet card)"
            )

    if orders:
        expected_orders = list(range(1, len(scenario_files) + 1))
        if sorted(orders) != expected_orders:
            errors.append(
                f"scenarios/*.yaml: scenario 'order' values must form contiguous 1..{len(scenario_files)}, got {sorted(orders)}"
            )

    a4_path = deck_dir / "a4-sheet.yaml"
    a4_selected_count = 0
    if a4_path.is_file():
        try:
            a4 = yaml.safe_load(a4_path.read_text(encoding="utf-8"))
        except Exception as exc:  # noqa: BLE001
            errors.append(f"a4-sheet.yaml: YAML parse error: {exc}")
            a4 = None

        if a4 is not None:
            if strict_en:
                check_no_cjk(a4, "a4-sheet.yaml", errors)
            if check_exact_keys(a4, "a4-sheet.yaml", {"deckId", "title", "sections"}, A4_ALLOWED_KEYS, errors):
                if a4["deckId"] != deck_id:
                    errors.append(f"a4-sheet.yaml.deckId: expected {deck_id!r}, got {a4['deckId']!r}")
                secs = a4["sections"]
                if not isinstance(secs, list) or not secs:
                    errors.append("a4-sheet.yaml.sections: must be non-empty list")
                else:
                    seen_sec_ids: set[str] = set()
                    seen_a4_cards: set[str] = set()
                    for sidx, sec in enumerate(secs):
                        spath = f"a4-sheet.yaml.sections[{sidx}]"
                        if check_exact_keys(sec, spath, A4_SECTION_KEYS, A4_SECTION_KEYS, errors):
                            sec_id = sec["id"]
                            if not isinstance(sec_id, str) or not STAGE_ID_RE.match(sec_id):
                                errors.append(f"{spath}.id: invalid slug {sec_id!r}")
                            elif sec_id in seen_sec_ids:
                                errors.append(f"{spath}.id: duplicate section id {sec_id!r}")
                            seen_sec_ids.add(sec_id)

                            cids = sec["speakingCardIds"]
                            if not isinstance(cids, list) or not cids:
                                errors.append(f"{spath}.speakingCardIds: must be non-empty list")
                            else:
                                for cid in cids:
                                    a4_selected_count += 1
                                    if cid not in seen_speaking_ids:
                                        errors.append(f"{spath}.speakingCardIds: unknown speakingCardId {cid!r}")
                                    elif cid in seen_a4_cards:
                                        errors.append(f"{spath}.speakingCardIds: duplicate speakingCardId {cid!r}")
                                    seen_a4_cards.add(cid)

    ext_ratio = round(external_speaking / total_speaking, 3) if total_speaking else 0.0
    stats = {
        "deckId": deck_id,
        "focusSourceId": focus_id,
        "scenarios": len(scenario_files),
        "stagePerspectives": dict(sorted(stage_persp_counts.items())),
        "totalSpeakingCards": total_speaking,
        "externalSpeakingCards": external_speaking,
        "externalCardShare": ext_ratio,
        "moveTypes": dict(sorted(move_type_counts.items())),
        "whenToUseWordRange": [min(wtu_words), max(wtu_words)] if wtu_words else [],
        "outlineLineCountRange": [min(outline_line_counts), max(outline_line_counts)] if outline_line_counts else [],
        "outlineLineWordRange": [min(outline_line_words), max(outline_line_words)] if outline_line_words else [],
        "scriptWordRange": [min(script_words), max(script_words)] if script_words else [],
        "scriptWordMean": round(sum(script_words) / len(script_words), 1) if script_words else 0.0,
        "estimatedSecondsRange": [min(script_seconds), max(script_seconds)] if script_seconds else [],
        "a4SelectedCards": a4_selected_count,
    }
    return errors, stats


def main() -> None:
    parser = argparse.ArgumentParser(description="Validate a Group Discussion Scenario Deck.")
    parser.add_argument("deck_dir", type=Path, help="Path to local-prep/<deck-id> directory")
    parser.add_argument("--json", action="store_true", help="Output result as JSON")
    args = parser.parse_args()

    errors, stats = validate_deck(args.deck_dir.resolve())
    if args.json:
        print(json.dumps({"ok": not errors, "errors": errors, "referenceStats": stats}, indent=2))
    else:
        print("Reference Telemetry (non-blocking):", json.dumps(stats, ensure_ascii=False))
        if errors:
            print(f"VALIDATION FAILED ({len(errors)} hard error(s)):")
            for err in errors:
                print(f" - {err}")
        else:
            print("VALIDATION PASSED: 0 hard errors.")

    sys.exit(1 if errors else 0)


if __name__ == "__main__":
    main()
