#!/usr/bin/env python3
"""Offline syntax check for the Snowflake warehouse SQL (warehouse/snowflake).

Substitutes the ${...} placeholders with sample values and parses every
statement with sqlglot's Snowflake dialect. This catches typos and BigQuery-isms
without a Snowflake account; it is NOT a substitute for running the scripts
against a real (or trial) Snowflake account before go-live.

Statements sqlglot cannot model (account objects: WAREHOUSE, RESOURCE MONITOR,
USER, GRANT, TASK wrappers, ALTER TASK) are skipped by keyword; the SQL bodies
inside CREATE TASK ... AS are extracted and parsed on their own.

Usage: python3 scripts/validate_snowflake_sql.py   (needs `pip install sqlglot`)
"""
from __future__ import annotations

import pathlib
import re
import sys

import sqlglot

ROOT = pathlib.Path(__file__).resolve().parent.parent / "warehouse" / "snowflake"

SAMPLE = {
    "database": "FGP",
    "schema": "FGP_RAW",
    "window_months": "13",
    "retention_days": "761",
    "rollup_cron": "USING CRON 0 5 * * * UTC",
    "loader_public_key": "MIIB",
    "dashboard_public_key": "MIIB",
    "monthly_credit_quota": "100",
}

SKIP = re.compile(
    r"^\s*(CREATE\s+(WAREHOUSE|RESOURCE\s+MONITOR|ROLE|USER|DATABASE|SCHEMA)|"
    r"ALTER\s+(WAREHOUSE|TASK)|GRANT|USE\s+ROLE)",
    re.I,
)
TASK = re.compile(r"^\s*CREATE\s+OR\s+REPLACE\s+TASK\b.*?\bAS\b\s*(.*)$", re.I | re.S)


def statements(text: str) -> list[str]:
    """Split on ';' outside string literals and BEGIN...END blocks; drop
    whole-line comments."""
    text = "\n".join(l for l in text.splitlines() if not l.strip().startswith("--"))
    out: list[str] = []
    buf: list[str] = []
    depth = 0
    i = 0
    while i < len(text):
        ch = text[i]
        if ch == "'":
            j = i + 1
            while j < len(text):
                if text[j] == "'" and text[j + 1 : j + 2] == "'":
                    j += 2
                    continue
                if text[j] == "'":
                    break
                j += 1
            buf.append(text[i : j + 1])
            i = j + 1
            continue
        word = re.match(r"\b(BEGIN|END)\b", text[i:], re.I) if (i == 0 or not text[i - 1].isalnum() and text[i - 1] != "_") else None
        if word:
            depth += 1 if word.group(1).upper() == "BEGIN" else -1
            buf.append(word.group(0))
            i += len(word.group(0))
            continue
        if ch == ";" and depth == 0:
            stmt = "".join(buf).strip()
            if stmt:
                out.append(stmt)
            buf = []
        else:
            buf.append(ch)
        i += 1
    tail = "".join(buf).strip()
    if tail:
        out.append(tail)
    return out


def main() -> int:
    failures = 0
    checked = 0
    for path in sorted(ROOT.rglob("*.sql")):
        text = path.read_text()
        for key, value in SAMPLE.items():
            text = text.replace("${" + key + "}", value)
        leftover = re.findall(r"\$\{[a-z_]+\}", text)
        if leftover:
            print(f"FAIL {path.relative_to(ROOT)}: unknown placeholders {sorted(set(leftover))}")
            failures += 1
            continue
        for stmt in statements(text):
            m = TASK.match(stmt)
            bodies = [stmt]
            if m:
                body = m.group(1).strip()
                if body.upper().startswith("BEGIN"):
                    body = re.sub(r"^BEGIN|END$", "", body, flags=re.I).strip()
                    bodies = [s.strip() for s in body.split(";") if s.strip()]
                else:
                    bodies = [body]
            elif SKIP.match(stmt):
                continue
            for body in bodies:
                # Session variables ($name) are valid Snowflake; sqlglot models them.
                try:
                    sqlglot.parse_one(body, read="snowflake")
                    checked += 1
                except (sqlglot.errors.ParseError, sqlglot.errors.TokenError) as exc:
                    failures += 1
                    print(f"FAIL {path.relative_to(ROOT)}:\n{body[:200]}...\n  {exc}\n")
    print(f"Parsed {checked} Snowflake statements; {failures} failure(s).")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
