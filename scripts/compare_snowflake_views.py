#!/usr/bin/env python3
"""Equivalence check: BigQuery views vs their Snowflake ports.

Loads the same randomized raw_pixel_events sample into an in-memory DuckDB,
runs each BigQuery view body (warehouse/ddl) and its Snowflake port
(warehouse/snowflake/ddl) — both transpiled to DuckDB by sqlglot — and asserts
they return identical row sets. This proves the port preserves the consent gate,
bot exclusion, re-link gate and person-picking semantics without needing either
warehouse.

Usage: python3 scripts/compare_snowflake_views.py   (needs sqlglot + duckdb)
"""
from __future__ import annotations

import pathlib
import random
import re
import sys

import duckdb
import sqlglot

WAREHOUSE = pathlib.Path(__file__).resolve().parent.parent / "warehouse"

# (BigQuery view body, Snowflake port) — in dependency order.
PAIRS = [
    ("identity_map", "02_identity_map.sql"),
    ("person_map", "03_person_map.sql"),
    ("cross_site_value", "04_cross_site_value.sql"),
]


def strip_comments(text: str) -> str:
    return "\n".join(l for l in text.splitlines() if not l.strip().startswith("--"))


def bigquery_body(name: str) -> str:
    text = strip_comments((WAREHOUSE / "ddl" / f"{name}.sql").read_text())
    text = text.replace("${project_id}.${dataset_id}.", "").replace("`", "")
    sql = sqlglot.transpile(text, read="bigquery", write="duckdb")[0]
    # DuckDB lacks LIMIT inside ARRAY_AGG; taking element [1] of the ordered
    # aggregate is the same pick.
    return sql.replace(" LIMIT 1)[1]", ")[1]")


def snowflake_body(fname: str) -> str:
    text = strip_comments((WAREHOUSE / "snowflake" / "ddl" / fname).read_text())
    text = text.replace("${database}.${schema}.", "").strip()
    text = re.sub(r"^CREATE OR REPLACE VIEW \w+ AS", "", text).rstrip().rstrip(";")
    return sqlglot.transpile(text, read="snowflake", write="duckdb")[0]


def load_sample(con: duckdb.DuckDBPyConnection, n: int = 2000, seed: int = 7) -> None:
    con.execute(
        """CREATE TABLE raw_pixel_events(
             event_id VARCHAR, received_at TIMESTAMPTZ, ti_uid VARCHAR, ti_global VARCHAR,
             email_sha256 VARCHAR, phone_sha256 VARCHAR, device_fp VARCHAR,
             device_fp_confidence DOUBLE, device_fp_ios_guarded BOOLEAN,
             tracking_allowed BOOLEAN, bot_flag BOOLEAN, pixel_id VARCHAR,
             account_id VARCHAR, event_name VARCHAR)"""
    )
    rng = random.Random(seed)

    def maybe(pool: list[str], p: float) -> str | None:
        return rng.choice(pool) if rng.random() < p else None

    rows = []
    for i in range(n):
        rows.append(
            (
                f"e{i}",
                f"2026-0{rng.randint(1, 3)}-1{rng.randint(0, 9)} 12:00:00+00",
                maybe([f"u{k}" for k in range(12)], 0.8),
                maybe([f"g{k}" for k in range(5)], 0.5),
                maybe([f"em{k}" for k in range(5)], 0.3),
                maybe([f"ph{k}" for k in range(3)], 0.2),
                maybe([f"fp{k}" for k in range(4)], 0.5),
                rng.choice([None, 0.2, 0.5, 0.6, 0.9]),
                rng.choice([None, True, False]),
                rng.choice([None, True, True, False]),
                rng.choice([None, False, False, True]),
                rng.choice(["px1", "px2", "px3"]),
                "acc",
                rng.choice(["pageview", "lead"]),
            )
        )
    con.executemany(
        "INSERT INTO raw_pixel_events VALUES (" + ",".join("?" * 14) + ")", rows
    )


def main() -> int:
    con = duckdb.connect()
    load_sample(con)
    failures = 0
    for name, fname in PAIRS:
        expected = con.execute(bigquery_body(name)).fetchall()
        actual = con.execute(snowflake_body(fname)).fetchall()
        # Later views read the earlier ones by name; register the BigQuery body.
        con.execute(f"CREATE VIEW {name} AS {bigquery_body(name)}")
        key = lambda r: tuple(str(x) for x in r)  # noqa: E731
        same = sorted(expected, key=key) == sorted(actual, key=key)
        print(f"{'OK  ' if same else 'FAIL'} {name}: {len(expected)} BigQuery rows vs {len(actual)} Snowflake rows")
        failures += 0 if same else 1
    if not failures and not all(con.execute(f"SELECT COUNT(*) FROM {n}").fetchone()[0] for n, _ in PAIRS):
        print("FAIL: a view returned no rows — the sample no longer exercises it")
        failures += 1
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
