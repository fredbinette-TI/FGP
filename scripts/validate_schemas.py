#!/usr/bin/env python3
"""Offline validation for the warehouse schemas — no GCP credentials required.

Checks performed:
  1. Each infra/terraform/schemas/*.json parses and every field has a
     name / type / mode (with valid enum values).
  2. Each warehouse/ddl/<name>.sql declares the same columns (name, type, mode)
     as its JSON counterpart, so schema drift fails the build.

Exit code 0 on success, 1 on any failure.
"""
from __future__ import annotations

import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
SCHEMA_DIR = REPO_ROOT / "infra" / "terraform" / "schemas"
DDL_DIR = REPO_ROOT / "warehouse" / "ddl"

VALID_TYPES = {"STRING", "TIMESTAMP", "JSON", "INT64", "BOOL", "FLOAT64", "NUMERIC", "DATE", "BYTES"}
VALID_MODES = {"REQUIRED", "NULLABLE", "REPEATED"}

# Matches a column definition line inside a CREATE TABLE column block, e.g.
#   event_id STRING NOT NULL OPTIONS (...)
COLUMN_RE = re.compile(
    r"^\s*(?P<name>[a-zA-Z_][a-zA-Z0-9_]*)\s+(?P<type>[A-Z0-9]+)\b(?P<rest>.*)$"
)


def fail(msg: str) -> None:
    print(f"FAIL: {msg}", file=sys.stderr)


def load_json_schema(path: Path) -> list[dict] | None:
    try:
        data = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as exc:
        fail(f"{path.name}: not valid JSON: {exc}")
        return None
    if not isinstance(data, list) or not data:
        fail(f"{path.name}: expected a non-empty JSON array of fields")
        return None
    ok = True
    for i, field in enumerate(data):
        if not isinstance(field, dict):
            fail(f"{path.name}: field #{i} is not an object")
            ok = False
            continue
        for key in ("name", "type", "mode"):
            if key not in field:
                fail(f"{path.name}: field #{i} ({field.get('name', '?')}) missing '{key}'")
                ok = False
        if field.get("type") and field["type"] not in VALID_TYPES:
            fail(f"{path.name}: field '{field.get('name')}' has unknown type '{field['type']}'")
            ok = False
        if field.get("mode") and field["mode"] not in VALID_MODES:
            fail(f"{path.name}: field '{field.get('name')}' has unknown mode '{field['mode']}'")
            ok = False
    return data if ok else None


def parse_ddl_columns(path: Path) -> dict[str, str] | None:
    """Return {column_name: 'TYPE:MODE'} parsed from the CREATE TABLE block."""
    text = path.read_text()
    # Isolate the column block: first '(' after the table name up to the
    # line that starts the partitioning / options clause.
    open_idx = text.find("(", text.find("CREATE TABLE"))
    if open_idx == -1:
        fail(f"{path.name}: no CREATE TABLE column block found")
        return None
    # Walk to the matching close paren.
    depth = 0
    close_idx = -1
    for i in range(open_idx, len(text)):
        if text[i] == "(":
            depth += 1
        elif text[i] == ")":
            depth -= 1
            if depth == 0:
                close_idx = i
                break
    if close_idx == -1:
        fail(f"{path.name}: unbalanced parentheses in column block")
        return None

    block = text[open_idx + 1 : close_idx]
    columns: dict[str, str] = {}
    for raw_line in block.splitlines():
        line = raw_line.strip().rstrip(",")
        if not line:
            continue
        m = COLUMN_RE.match(line)
        if not m:
            fail(f"{path.name}: could not parse column line: {raw_line!r}")
            return None
        name = m.group("name")
        col_type = m.group("type")
        mode = "REQUIRED" if re.search(r"\bNOT\s+NULL\b", m.group("rest")) else "NULLABLE"
        columns[name] = f"{col_type}:{mode}"
    return columns


def check_parity(name: str) -> bool:
    json_path = SCHEMA_DIR / f"{name}.json"
    ddl_path = DDL_DIR / f"{name}.sql"

    schema = load_json_schema(json_path)
    if schema is None:
        return False
    ddl_cols = parse_ddl_columns(ddl_path)
    if ddl_cols is None:
        return False

    json_cols = {f["name"]: f"{f['type']}:{f['mode']}" for f in schema}

    ok = True
    if set(json_cols) != set(ddl_cols):
        only_json = sorted(set(json_cols) - set(ddl_cols))
        only_ddl = sorted(set(ddl_cols) - set(json_cols))
        if only_json:
            fail(f"{name}: columns in JSON but not DDL: {only_json}")
        if only_ddl:
            fail(f"{name}: columns in DDL but not JSON: {only_ddl}")
        ok = False

    for col in sorted(set(json_cols) & set(ddl_cols)):
        if json_cols[col] != ddl_cols[col]:
            fail(f"{name}: column '{col}' differs — JSON={json_cols[col]} DDL={ddl_cols[col]}")
            ok = False

    if ok:
        print(f"OK: {name} — {len(json_cols)} columns, JSON <-> DDL parity verified")
    return ok


def main() -> int:
    if not SCHEMA_DIR.is_dir():
        fail(f"schema dir not found: {SCHEMA_DIR}")
        return 1

    names = sorted(p.stem for p in SCHEMA_DIR.glob("*.json"))
    if not names:
        fail("no schema JSON files found")
        return 1

    all_ok = True
    for name in names:
        if not (DDL_DIR / f"{name}.sql").exists():
            fail(f"{name}: JSON schema has no matching warehouse/ddl/{name}.sql")
            all_ok = False
            continue
        all_ok = check_parity(name) and all_ok

    print("\nAll schema checks passed." if all_ok else "\nSchema checks FAILED.")
    return 0 if all_ok else 1


if __name__ == "__main__":
    sys.exit(main())
