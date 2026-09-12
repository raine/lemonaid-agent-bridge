# Lemonaid Agent Bridge

`lemonaid` lets coding agents read bookkeeping data and download documents from
one Lemonaid company through your signed-in Chrome session. Credentials stay in
Chrome, and the bridge only permits the capabilities and folders you approve.

It can upload and save purchase PDF receipts and additive receipt attachments
after explicit authorization. Bank statements still use Lemonaid's visible
form and stop before Save.

## Requirements

- macOS on Apple Silicon or Linux on x86-64
- Google Chrome
- SQLite 3 with its command-line shell and JSON functions
- Python 3 for archive output publishing
- A signed-in `https://lemonaid.lemontree.fi` tab that stays open while the CLI
  accesses Lemonaid
- The Finnish Business ID of the company you want to use
- Enough local disk space for source documents, database snapshots, and backups

## Quick start

### 1. Install the CLI

With Homebrew:

```sh
brew install raine/lemonaid-agent-bridge/lemonaid
```

Or with the release installer:

```sh
curl -fsSL https://raw.githubusercontent.com/raine/lemonaid-agent-bridge/main/scripts/install | bash
```

### 2. Configure the bridge

```sh
lemonaid install
```

Choose the company, capabilities, and approved folders. An approved download
folder is a directory where the bridge may create archives and downloaded
files, including any subdirectories. An approved upload folder limits
which local PDFs may be uploaded. `--statement-folder` and its
`--upload-root` alias configure the same approved folders for all PDF uploads.
A later install uses the saved configuration as its defaults.

New installations place the unpacked extension in a visible, user-owned
folder:

- macOS: `~/Applications/Lemonaid Agent Bridge Extension`
- Linux: `~/lemonaid-agent-bridge-extension`

Choose another dedicated directory with:

```sh
lemonaid install --extension-directory /absolute/path/to/extension
```

The selected path is saved for later upgrades. Existing installations keep
their established extension directory unless this option is supplied.

### 3. Load the Chrome extension

The installer prints the unpacked extension directory. Load it once in Chrome:

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Select **Load unpacked** and choose the printed extension directory.
4. Reload the signed-in Lemonaid tab.

On macOS, press Command-Shift-G in Chrome's folder dialog and paste the printed
path if the directory is not shown. This is useful for existing installations
that retain an extension directory below `~/Library`.

### 4. Verify the connection

```sh
lemonaid doctor
```

`doctor` checks the local bridge, Chrome connection, signed-in company, and
configured capabilities.

## Use with a coding agent

Install the bundled skill so supported coding agents know how to use the CLI
safely:

```sh
lemonaid skill install
```

Claude Code, OpenCode, and Codex are supported. Run `lemonaid skill` to print
the instructions without installing them, or select one integration explicitly:

```sh
lemonaid skill install --agent claude
```

## Capabilities

Each operation requires its capability to be enabled during setup.

| Capability              | Allows                                                           |
| ----------------------- | ---------------------------------------------------------------- |
| `profile.read`          | Read the active user and company profile                         |
| `accounting.read`       | Read monthly accounting status                                   |
| `receipts.read`         | List and inspect receipts and related records                    |
| `receipts.write`        | Upload and save a purchase receipt, with `receipts.read`         |
| `receipts.attachments.write` | Upload and save an additive PDF attachment, with `receipts.read`          |
| `invoices.read`         | List and inspect outgoing invoices                               |
| `reports.read`          | Read bookkeeping reports and account details                     |
| `documents.read`        | List company documents by fiscal year                            |
| `payroll.read`          | List and inspect payroll records                                 |
| `files.download`        | Download files when the matching read capability is also enabled |
| `bank-statements.write` | Prepare a bank statement form without saving it                  |

`files.download` requires an approved download folder.
Each PDF upload capability requires an approved upload folder. Enabling
`bank-statements.write` does not enable purchase receipt or attachment saving.

Inspect the active configuration with:

```sh
lemonaid capabilities
lemonaid config-path
```

Run `lemonaid install` again to change the company, capabilities, or approved
folders.

## Common commands

| Task                      | Command                                                     |
| ------------------------- | ----------------------------------------------------------- |
| Bookkeeping archive sync  | `lemonaid sync --archive /absolute/archive/path`            |
| Company profile           | `lemonaid profile`                                          |
| Monthly accounting status | `lemonaid accounting status`                                |
| Receipts                  | `lemonaid receipts list`, `get`, or `download`              |
| Outgoing invoices         | `lemonaid invoices list`, `inventory`, `get`, or `download` |
| Reports                   | `lemonaid reports get` or `download`                        |
| Company documents         | `lemonaid documents list` or `download`                     |
| Payroll                   | `lemonaid payroll inventory`, `get`, or `download`          |

For example:

```sh
lemonaid receipts list --from 2026-01-01 --to 2026-01-31
lemonaid receipts get --id RECORD_ID
```

Date ranges are inclusive and use `YYYY-MM-DD`. Use IDs returned by list or
inventory commands when reading individual records.

Run `lemonaid --help` or `lemonaid <command> --help` for all commands, accepted
values, and options.

## Start and maintain a bookkeeping archive

The same `lemonaid sync` command creates a provider-neutral archive, captures
its full baseline, and performs later incremental refreshes.

### 1. Prepare the bridge and archive directory

During `lemonaid install`, enable these capabilities:

- `profile.read`
- `accounting.read`
- `receipts.read`
- `invoices.read`
- `reports.read`
- `documents.read`
- `payroll.read`
- `files.download`

Approve a parent as a download and archive folder, then create an empty archive
directory inside it:

```sh
mkdir -p /absolute/path/to/bookkeeping/company-archive
lemonaid doctor
```

Confirm that `doctor` reports the intended company, an authenticated session,
and every required capability. Keep the signed-in Lemonaid tab open during the
sync.

### 2. Capture the baseline

```sh
lemonaid sync \
  --archive /absolute/path/to/bookkeeping/company-archive
```

The archive directory must exist, be empty or contain a compatible archive,
and live inside an approved download and archive folder. For an empty directory,
the command verifies the live company identity before materializing the embedded
archive template. It then captures the complete available catalog, calendar-month
records, downloaded files, payroll inventory, and authorized fiscal-year
ledger reports.

A full baseline can take tens of minutes and use hundreds of megabytes,
depending on company history and document volume. Concise progress is printed
to standard error. Add `--json` when a script needs the stable result on
standard output.

### 3. Run incremental refreshes

Use the same command again:

```sh
lemonaid sync \
  --archive /absolute/path/to/bookkeeping/company-archive
```

Successful baseline completion is stored in the archive database. Later runs
refresh recent or changed months, rotate through older months, update eligible
ledger years, and avoid downloading unchanged file versions. Existing archives
own their schema version, contract programs, completion state, and ledger
replacement authorizations through `archive.json` and their state query.

### What the command guarantees

Each catalog, month, and fiscal-year unit has immutable source evidence and one
SQLite transaction. Checkpoints advance only after source controls and archive
validation pass. The command reads and downloads from Lemonaid without changing
provider state.

Before database writes, the command uses SQLite's backup API to create and
verify `manifests/bookkeeping-pre-sync.sqlite`. This protects the
immediately preceding database state but is not a complete backup strategy. Do
not copy a live SQLite file without its WAL state. Use SQLite `.backup` for
additional database snapshots.

A failed workspace is evidence and lives under `sync/failed/`. Do not edit it.
Correct the connection, capability, provider, or archive-contract problem and
run the same command again. The command resumes from successful checkpoints and
recovers committed publications after interruption.

### Archive contents

A bootstrapped archive contains:

- `archive.json` for company identity and sync contract declarations
- `bookkeeping.sqlite` for normalized records and checkpoints
- `sources/lemonaid/runs/` for immutable provider evidence
- `objects/sha256/` for downloaded files stored by content hash
- `sync/staging/` and `sync/failed/` for transaction workspaces
- `exports/` for portable CSV and JSONL views
- `manifests/` for the database snapshot, checksums, integrity report, and
  pre-sync backup
- `system/` for archive-owned schema, apply, state, integrity, and publishing
  programs

The generated `.gitignore` excludes the live database, source evidence,
downloaded objects, workspaces, generated exports, and database snapshots. Git
can track archive definitions and text manifests, but it is not a backup for
the excluded bookkeeping data. Archive definitions and manifests contain
company metadata, so any Git remote must be private and access-controlled.

### Verify an archive

Every successful sync runs the archive integrity gate and publishes outputs.
The embedded generic archive can also be checked manually from its root:

```sh
sqlite3 bookkeeping.sqlite < system/queries/integrity.sql
shasum -a 256 -c manifests/checksums.sha256       # macOS
sha256sum -c manifests/checksums.sha256           # Linux
```

Run the checksum command for the operating system in use. The integrity command
and checksum verification must succeed. A successful sync leaves
`sync/staging/` empty.

Inspect `manifests/integrity.json`, `exports/runs.csv`, and
`exports/validations.csv` for a portable summary of captured state.

## Download files

Downloads require `files.download`, the matching read capability, and an
existing output directory inside an approved download folder.

```sh
lemonaid receipts download \
  --id RECORD_ID \
  --output /absolute/path/to/archive
```

Invoice, report, company document, and payroll downloads use the same approved
folder rules. The bridge verifies each file and refuses to replace an existing
file.

## Upload and save purchase receipts

Enable `receipts.read` and `receipts.write` for creation, or
`receipts.attachments.write` for attachments. Approve the PDF folder with
`lemonaid install --statement-folder /absolute/path/to/receipts` or
`--upload-root`. Keep exactly one signed-in Lemonaid tab connected for
company-scoped authentication. Receipt saving uses direct requests, not forms.

Start with a read-only preview:

```sh
lemonaid receipts create \
  --file /absolute/path/to/receipt.pdf \
  --date 2026-09-12 --amount 12,34 --payment-source personal \
  --note "Office supplies"
```

Use `--payment-source company` for company funds. Amounts must be positive,
at most 999999.99, with at most two decimal places using a point or comma.
Dates must be valid calendar dates within 48 months into the past and 12 months
into the future. Calendar dates use Chrome's local timezone. PDFs require a
`.pdf` extension, fit the approved size limit (maximum 25 MiB), and pass the
local resource-limited parser with 1 to 100 pages. Encrypted and interactive
PDFs, unsupported page trees and malformed content are refused before upload.
Local parsing does not guarantee subsequent server rendering. The parser child
has an 8-second CPU limit, 12-second parent timeout, and 512 MiB live Rust-heap
allocation budget. That budget is not an RSS limit or a security sandbox.

The file worker has a **45-second total budget**, including approved-folder
checks, reading the PDF, parsing it, sending chunks to Chrome and the final file
identity check. Slow Chrome output can exhaust this budget even if the PDF opens
quickly. On expiry, the transfer cannot complete. Chrome does not authorize or
start a server upload without the final transfer-completion message
(`receipt_end`), even if it has already received PDF chunks.

If a receipt worker is still stopping or cannot be reaped, wait for cleanup.
Further receipt workers are refused while cleanup is pending. If it persists,
inspect the bridge and the OS permission state before restarting the bridge.
Do not automatically retry the command or change folder permissions to release
an uninspected stalled process.

The preview parses the local PDF and reads the configured company and receipt
inventory. It does not upload, navigate, edit a form, or save. Review the local
PDF, file checksum/page count, company, purchase details including the VAT
default, and duplicate matches. To authorize **both upload and save**, repeat
the unchanged command with:

```sh
--yes --authorization TOKEN_FROM_PREVIEW
```

The token is single-use, expires after ten minutes and is lost when the extension
restarts. Changed file bytes, fields, overrides, target, tab, company or relevant
remote state require a fresh preview. Same-date/amount matches require separate
explicit approval and a new preview with `--allow-duplicate`. An incomplete
search cannot be overridden, including with `--yes`. Duplicate checking is not
globally serializable: another client can create a matching receipt concurrently.

### Attach to an existing purchase receipt

```sh
lemonaid receipts attach \
  --id RECORD_ID --file /absolute/path/to/attachment.pdf
```

Review the exact target and existing originals. Existing originals require
separate approval and a fresh preview with `--allow-existing-attachments`.
Then repeat with `--yes --authorization TOKEN_FROM_PREVIEW`.

Only unlocked, undeleted plain purchase receipts (`type=tosite`) are supported.
Purchase invoices, payments, sales, bank statements, payroll, workflow-transition
fields and unsupported record shapes are refused before upload. Attachments
preserve notes, accounting fields, original IDs, existing page associations and
deletion flags. There is no attachment note-editing option. Existing page order
must permit adding pages without renumbering old pages.

### Results and interrupted operations

`originalUploaded: true` means storage acknowledged the exact object, byte count
and checksum. `receiptCommitted: true` means the atomic receipt/history/job
commit was acknowledged. `saved: true` requires exact readback of the receipt
and its new, operation-specific history document written in the same atomic
batch. The new-folder mapping for creation shares that batch, so it is persisted
with them even when the commit response was lost; portal rules deny reading the
`kuitit-realtimedb` mapping, so no mapping request is made. No page images are
uploaded; Lemonaid's processing job owns rendering. `processingVerified: false`
and `processingStatus: "unknown"` explicitly mean backend processing is
unverified. Direct REST save acceptance has offline coverage, not live
implementation acceptance verification.

**Saving has server-side effects.** Authorization permits original storage,
receipt/history writes, a folder mapping for creation, and a processing job.
An uploaded PDF can remain when saving fails. The bridge never automatically
retries uploads or writes and never rolls back by deleting anything.

Failures distinguish `saved: false` (no receipt commit submitted or definitively
rejected) from
`saved: null` (unverified or ambiguous), with operation/receipt/original/history
IDs. A commit whose exact receipt or operation-specific history readback fails
remains unverified, not a successful save claim. A persistent operation journal
blocks new uploads after an uncertain or partial operation, including after
restart. A subsequent preview can reconcile a submitted commit by read-only
checks and reports that the newly requested operation was not executed. If
reconciliation cannot prove the save, the fence remains. Inspect the exact IDs
and contact the bridge maintainer;
do not clear the journal or repeat the write blindly.

## Prepare a bank statement

Run a dry run first:

```sh
lemonaid bank-statements prepare \
  --file /absolute/path/to/statement.pdf \
  --month 2026-07
```

Check the preview, then repeat the command with `--yes`. The bridge opens the
bank-statement page, selects the PDF, fills the month, and stops. Verify the
company, file, and month in Chrome before clicking Save.

## Troubleshooting

| Problem                          | What to do                                                 |
| -------------------------------- | ---------------------------------------------------------- |
| Chrome connection is unavailable | Open and reload the signed-in Lemonaid tab                 |
| The wrong company is active      | Switch to the configured company and run `lemonaid doctor` |
| A capability is missing          | Run `lemonaid install` and enable it                       |
| An archive path is rejected      | Approve its parent with `lemonaid install --download-folder` |
| A download is rejected           | Use a directory inside an approved download folder         |
| A sync fails                     | Preserve and inspect `sync/failed/`, then rerun the command |
| The extension does not connect   | Reload the unpacked extension and the Lemonaid tab         |

## Security summary

- Lemonaid credentials and authentication tokens stay inside Chrome.
- Every request is restricted to the configured Finnish Business ID.
- Capabilities limit which operations the bridge accepts.
- Downloads and uploads stay within explicitly approved folders.
- Downloads never replace existing files.
- Bank statement preparation requires explicit confirmation and leaves Save to
  you.

## Related project

For companies using Holvi, see
[Holvi Agent Bridge](https://github.com/raine/holvi-agent-bridge).

## Build from source

Building requires Rust 1.85 or later, Bun, and the locked dependencies:

```sh
bun install --frozen-lockfile
bun run sync:artifacts
cargo build --locked
```

This project is licensed under the [MIT License](LICENSE). See
[CHANGELOG.md](CHANGELOG.md) for release notes.
