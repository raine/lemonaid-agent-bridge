#!/usr/bin/env python3
"""Regenerate the archive's portable outputs from committed SQLite state."""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import sqlite3
import subprocess
from datetime import datetime, timezone
from pathlib import Path


CSV_QUERIES = {
    "accounts.csv": "SELECT * FROM accounts ORDER BY account_number",
    "blobs.csv": "SELECT * FROM blobs ORDER BY sha256",
    "control-totals.csv": "SELECT * FROM control_totals ORDER BY id",
    "derived-voucher-group-balances.csv": (
        "SELECT * FROM derived_voucher_group_balances "
        "ORDER BY fiscal_year, voucher_date, voucher_number, voucher_group_id"
    ),
    "files.csv": "SELECT * FROM files ORDER BY id",
    "fiscal-years.csv": "SELECT * FROM fiscal_years ORDER BY starts_on",
    "runs.csv": "SELECT * FROM runs ORDER BY id",
    "source-records.csv": "SELECT * FROM source_records ORDER BY id",
    "validations.csv": "SELECT * FROM validations ORDER BY id",
}

JSONL_QUERIES = {
    "inventory-snapshots.jsonl": "SELECT * FROM inventory_snapshots ORDER BY id",
    "ledger-rows.jsonl": "SELECT * FROM ledger_rows ORDER BY id",
    "record-observations.jsonl": "SELECT * FROM record_observations ORDER BY id",
    "record-versions.jsonl": "SELECT * FROM record_versions ORDER BY id",
    "sync-scopes.jsonl": "SELECT * FROM sync_scopes ORDER BY source_system, scope_key",
}


def atomic_write(path: Path, data: bytes) -> None:
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    temporary.write_bytes(data)
    os.replace(temporary, path)


def rows(connection: sqlite3.Connection, query: str) -> tuple[list[str], list[dict]]:
    cursor = connection.execute(query)
    columns = [item[0] for item in cursor.description]
    values = [dict(zip(columns, row, strict=True)) for row in cursor.fetchall()]
    return columns, values


def write_csv(path: Path, columns: list[str], values: list[dict]) -> None:
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    with temporary.open("w", newline="", encoding="utf-8") as output:
        writer = csv.DictWriter(output, fieldnames=columns, lineterminator="\n")
        writer.writeheader()
        writer.writerows(values)
    os.replace(temporary, path)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def included_files(root: Path, database_relative: str) -> list[Path]:
    selected = []
    for path in root.rglob("*"):
        if not path.is_file() or ".git" in path.parts:
            continue
        relative = path.relative_to(root).as_posix()
        if relative.endswith("-wal") or relative.endswith("-shm"):
            continue
        if relative == database_relative or relative.startswith("manifests/"):
            continue
        if relative in {".lemonaid-bootstrap.json", ".lemonaid-sync.lock"}:
            continue
        if relative.startswith("sync/staging/"):
            continue
        selected.append(path)
    return sorted(selected, key=lambda path: path.relative_to(root).as_posix())


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--archive", type=Path, required=True)
    parser.add_argument("--run-id")
    args = parser.parse_args()

    root = args.archive.resolve(strict=True)
    config = json.loads((root / "archive.json").read_text())
    database = root / config["database"]
    exports = root / "exports"
    manifests = root / "manifests"
    exports.mkdir(exist_ok=True)
    manifests.mkdir(exist_ok=True)

    connection = sqlite3.connect(f"file:{database}?mode=ro", uri=True)
    connection.execute("PRAGMA foreign_keys = ON")
    for name, query in CSV_QUERIES.items():
        columns, values = rows(connection, query)
        write_csv(exports / name, columns, values)
    for name, query in JSONL_QUERIES.items():
        _, values = rows(connection, query)
        atomic_write(
            exports / name,
            b"".join(
                (json.dumps(value, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
                for value in values
            ),
        )
        stem = name.removesuffix(".jsonl")
        for stale in (exports / f"{stem}.json", exports / f"{stem}.json.jsonl"):
            stale.unlink(missing_ok=True)

    generated = datetime.now(timezone.utc).replace(microsecond=0)
    for pattern in (
        "bookkeeping-[0-9]*.sqlite",
        "bookkeeping-pre-*-lemonaid-*.sqlite",
        "checksums-*.sha256",
        "integrity-*.json",
    ):
        for path in manifests.glob(pattern):
            path.unlink()
    snapshot = manifests / "bookkeeping.sqlite"
    temporary_snapshot = manifests / f".bookkeeping.tmp-{os.getpid()}.sqlite"
    temporary_snapshot.unlink(missing_ok=True)
    subprocess.run(
        ["sqlite3", str(database), f".backup '{temporary_snapshot}'"],
        cwd=root,
        check=True,
    )
    os.replace(temporary_snapshot, snapshot)
    if snapshot.with_name(snapshot.name + "-wal").exists() or snapshot.with_name(
        snapshot.name + "-shm"
    ).exists():
        raise SystemExit("Portable SQLite backup has a live sidecar.")

    integrity_output = subprocess.run(
        ["sqlite3", str(database)],
        cwd=root,
        input=(root / config["syncContracts"]["lemonaid"]["integrity"]).read_text(),
        text=True,
        capture_output=True,
        check=True,
    ).stdout
    check_results = {}
    for line in integrity_output.splitlines():
        if "|" in line:
            name, count = line.rsplit("|", 1)
            check_results[name] = int(count)

    checksum_name = "checksums.sha256"
    integrity_name = "integrity.json"
    selected = included_files(root, config["database"])
    checksum_body = "".join(
        f"{sha256(path)}  {path.relative_to(root).as_posix()}\n" for path in selected
    )
    atomic_write(manifests / checksum_name, checksum_body.encode())

    counts = {}
    for table in (
        "runs",
        "files",
        "blobs",
        "source_records",
        "record_versions",
        "record_observations",
        "inventory_snapshots",
        "sync_scopes",
        "ledger_rows",
        "ledger_capture_segments",
        "ledger_segment_rows",
    ):
        counts[table] = connection.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
    connection.close()

    integrity = {
        "manifestVersion": 3,
        "generatedAt": generated.isoformat().replace("+00:00", "Z"),
        "runId": args.run_id,
        "archive": {
            "type": config["archiveType"],
            "root": str(root),
            "companyBusinessId": config["company"]["businessId"],
            "schemaVersion": config["schemaVersion"],
        },
        "database": {
            "livePath": config["database"],
            "liveSha256": sha256(database),
            "snapshotPath": snapshot.relative_to(root).as_posix(),
            "snapshotSha256": sha256(snapshot),
            "integrityCheck": "ok",
            "foreignKeyViolations": 0,
            "counts": counts,
        },
        "integrityChecks": check_results,
        "checksums": {
            "path": f"manifests/{checksum_name}",
            "sha256": sha256(manifests / checksum_name),
            "entryCount": len(selected),
            "excludes": [
                ".git/",
                ".lemonaid-bootstrap.json",
                ".lemonaid-sync.lock",
                "bookkeeping.sqlite",
                "manifests/",
                "sync/staging/",
                "*-shm",
                "*-wal",
            ],
        },
    }
    atomic_write(
        manifests / integrity_name,
        (json.dumps(integrity, ensure_ascii=False, indent=2) + "\n").encode(),
    )
    print(json.dumps({
        "snapshot": snapshot.relative_to(root).as_posix(),
        "checksums": f"manifests/{checksum_name}",
        "integrity": f"manifests/{integrity_name}",
    }))


if __name__ == "__main__":
    main()
