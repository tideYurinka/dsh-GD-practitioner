#!/usr/bin/env python3
"""Verify zero exam-material leakage in non-ignored repository files.

Contains ZERO hardcoded exam terms. Dynamically verifies:
1. .gitignore blocks `exam sources/` and `local-prep/`, and zero files inside
   them are tracked by git;
2. When local `local-prep/*/deck.yaml` files exist on disk, extracts distinctive
   topic/author tokens from local `sourceCatalog` labels and scans all non-ignored
   repository files to prevent accidental exam content leakage before commit.
"""

from __future__ import annotations

import argparse
import re
import subprocess
import sys
from pathlib import Path

import yaml

REQUIRED_GITIGNORE_ENTRIES = (
    "exam sources/past exams",
    "exam sources/current exam",
    "local-prep/",
)

GENERIC_STOPWORDS = {
    # Pure English function words & generic academic/assessment meta-vocabulary only
    "about",
    "academic",
    "according",
    "action",
    "after",
    "against",
    "among",
    "analysis",
    "article",
    "assessment",
    "assigned",
    "author",
    "before",
    "between",
    "card",
    "cards",
    "case",
    "cited",
    "colleagues",
    "comment",
    "content",
    "criteria",
    "critical",
    "current",
    "data",
    "deck",
    "design",
    "development",
    "discussion",
    "during",
    "economic",
    "engineering",
    "english",
    "entries",
    "entry",
    "evaluation",
    "evidence",
    "exam",
    "exams",
    "extension",
    "external",
    "fact",
    "facts",
    "figure",
    "figures",
    "first",
    "formal",
    "global",
    "group",
    "hour",
    "hours",
    "informal",
    "institutional",
    "interactive",
    "international",
    "issue",
    "issues",
    "january",
    "july",
    "language",
    "local",
    "main",
    "marking",
    "material",
    "materials",
    "million",
    "model",
    "models",
    "monitor",
    "nature",
    "nearly",
    "note",
    "notes",
    "official",
    "open",
    "opinion",
    "optional",
    "other",
    "outline",
    "overview",
    "packet",
    "paper",
    "part",
    "parts",
    "past",
    "peer",
    "peers",
    "percent",
    "piece",
    "pilot",
    "pilots",
    "policy",
    "practice",
    "practitioner",
    "prep",
    "primary",
    "prior",
    "progress",
    "project",
    "prompt",
    "question",
    "questions",
    "reading",
    "real",
    "recovery",
    "reference",
    "references",
    "reliability",
    "report",
    "reports",
    "review",
    "right",
    "rubric",
    "rules",
    "sample",
    "scenario",
    "scenarios",
    "science",
    "script",
    "section",
    "sheet",
    "shown",
    "since",
    "single",
    "source",
    "sources",
    "speaking",
    "stage",
    "stakeholder",
    "standard",
    "standards",
    "state",
    "states",
    "student",
    "students",
    "study",
    "summary",
    "support",
    "survey",
    "system",
    "take",
    "task",
    "technical",
    "term",
    "terms",
    "text",
    "texts",
    "their",
    "there",
    "these",
    "those",
    "three",
    "through",
    "time",
    "title",
    "topic",
    "total",
    "trade",
    "turn",
    "turns",
    "under",
    "undergraduate",
    "unseen",
    "user",
    "using",
    "verified",
    "where",
    "which",
    "while",
    "within",
    "without",
    "world",
    "year",
    "years",
}

TOKEN_RE = re.compile(r"[A-Za-z][A-Za-z0-9-]{4,}")


def list_public_repo_files(repo_root: Path) -> list[Path]:
    proc = subprocess.run(
        ["git", "ls-files", "--cached", "--others", "--exclude-standard"],
        cwd=repo_root,
        check=True,
        capture_output=True,
        text=True,
    )
    return [repo_root / line for line in proc.stdout.splitlines() if line.strip()]


def extract_sensitive_tokens(repo_root: Path) -> set[str]:
    sensitive: set[str] = set()
    local_prep = repo_root / "local-prep"
    if not local_prep.is_dir():
        return sensitive

    for deck_yaml in local_prep.glob("*/deck.yaml"):
        try:
            data = yaml.safe_load(deck_yaml.read_text(encoding="utf-8")) or {}
        except Exception:  # noqa: BLE001
            continue
        for entry in data.get("sourceCatalog") or []:
            for field in ("label", "spokenCitation"):
                raw = entry.get(field) or ""
                for tok in TOKEN_RE.findall(raw):
                    low = tok.lower()
                    if low not in GENERIC_STOPWORDS and not low.isdigit():
                        sensitive.add(low)
    return sensitive


def check_repo(repo_root: Path) -> tuple[list[str], int, int]:
    issues: list[str] = []

    gitignore_path = repo_root / ".gitignore"
    if not gitignore_path.is_file():
        issues.append("Missing .gitignore at repository root")
    else:
        gi_lines = {ln.strip().rstrip("/") for ln in gitignore_path.read_text(encoding="utf-8").splitlines() if ln.strip()}
        for req in REQUIRED_GITIGNORE_ENTRIES:
            if req.rstrip("/") not in gi_lines:
                issues.append(f".gitignore missing required entry: {req!r}")

    pub_files = list_public_repo_files(repo_root)
    for pf in pub_files:
        rel = pf.relative_to(repo_root).as_posix()
        if rel.startswith("local-prep/") or rel.startswith("exam sources/"):
            issues.append(f"Forbidden local exam/prep file is not ignored by git: {rel}")

    sensitive_tokens = extract_sensitive_tokens(repo_root)
    if sensitive_tokens:
        word_pattern = re.compile(
            r"\b(" + "|".join(re.escape(t) for t in sorted(sensitive_tokens)) + r")\b",
            re.IGNORECASE,
        )
        for pf in pub_files:
            if not pf.is_file():
                continue
            rel = pf.relative_to(repo_root).as_posix()
            try:
                text = pf.read_text(encoding="utf-8")
            except UnicodeDecodeError:
                continue
            for lineno, line in enumerate(text.splitlines(), start=1):
                m = word_pattern.search(line)
                if m:
                    issues.append(
                        f"{rel}:{lineno}: matched local exam source token {m.group(0)!r}"
                    )

    return issues, len(pub_files), len(sensitive_tokens)


def main() -> None:
    parser = argparse.ArgumentParser(description="Check public repository files for exam leakage.")
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=Path(__file__).resolve().parents[4],
        help="Path to repository root",
    )
    args = parser.parse_args()

    issues, scanned_files, token_count = check_repo(args.repo_root.resolve())
    print(
        f"Desensitization scan: checked {scanned_files} public file(s) against "
        f"{token_count} dynamically extracted local source token(s)."
    )
    if issues:
        print(f"DESENSITIZATION CHECK FAILED ({len(issues)} issue(s)):")
        for item in issues:
            print(f" - {item}")
        sys.exit(1)

    print("DESENSITIZATION CHECK PASSED: 0 leaks detected.")


if __name__ == "__main__":
    main()
