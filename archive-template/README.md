# Company Bookkeeping Archive

This provider-neutral archive is synchronized from Lemonaid. Run commands from
the archive root.

## Synchronize

Confirm the bridge is connected to the company declared in `archive.json`:

```sh
lemonaid doctor
```

The archive must live inside a download and archive folder approved by
`lemonaid install`. This means the bridge may write within that folder and its
subdirectories. A full sync requires the profile, accounting, receipt, invoice,
report, document, payroll, and file-download capabilities.

Run the sync:

```sh
lemonaid sync --archive "$(pwd)"
```

The first run captures the full available baseline and can take tens of minutes.
Later runs use the same command and perform incremental refreshes from recorded
checkpoints. Progress is printed to standard error. Add `--json` for a stable
machine-readable result on standard output.

The command reads and downloads from Lemonaid without changing provider state.
Before archive writes, it creates and verifies
`manifests/bookkeeping-pre-sync.sqlite` with SQLite's backup API.

## Verify

A successful sync runs these checks itself. They can also be run manually:

```sh
sqlite3 bookkeeping.sqlite < system/queries/integrity.sql
shasum -a 256 -c manifests/checksums.sha256       # macOS
sha256sum -c manifests/checksums.sha256           # Linux
```

Run the checksum command for the operating system in use. The integrity command
and checksum verification must succeed. A successful sync leaves
`sync/staging/` empty.
Portable summaries live in `exports/` and `manifests/integrity.json`.

A failed workspace is immutable evidence under `sync/failed/`. Do not edit it.
Correct the external or archive-contract problem and run the same sync command
again. Successful checkpoints are reused.

## Archive model

- `archive.json` declares company identity and Lemonaid sync contract version 2.
- `bookkeeping.sqlite` stores normalized records, controls, and checkpoints.
- `sources/lemonaid/runs/` stores immutable source evidence.
- `objects/sha256/` stores downloaded files by content hash.
- `system/` contains archive-owned schema, apply, state, integrity, and
  publishing programs.
- `exports/` and `manifests/` represent the committed database state.

Everything below `sources/` is immutable source evidence. Monetary values in
the SQLite archive use integer cents. Derived voucher-number groups are a
searchable presentation of captured account reports, not a complete
provider-exported posting journal.

Outgoing invoice records and details are preserved. Their PDF renderings and
attachments require a provider-verified representation selection rule and are
reported as uncaptured when invoices exist.

A fresh live-evidence archive is independent of any imported or reconciled
archive for the same company. Compare provider controls rather than expecting
historical database rows to be identical.

The generated `.gitignore` excludes the live database, source evidence,
downloaded objects, workspaces, exports, and database snapshots. Git can track
archive definitions and text manifests, but it is not a backup for excluded
bookkeeping data. Archive definitions and manifests contain company metadata,
so any Git remote must be private and access-controlled. Use SQLite `.backup`
for additional database snapshots.
