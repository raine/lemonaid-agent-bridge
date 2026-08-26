# Lemonaid Agent Bridge

`lemonaid` lets coding agents read bookkeeping data and download documents from
one Lemonaid company through your signed-in Chrome session. Credentials stay in
Chrome, and the bridge only permits the capabilities and folders you approve.

It can also prepare a bank statement in Lemonaid's upload form. It never clicks
Save.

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
files, including any subdirectories. An approved bank-statement folder limits
which local PDFs may be prepared for upload. A later install uses the saved
configuration as its defaults.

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
| `invoices.read`         | List and inspect outgoing invoices                               |
| `reports.read`          | Read bookkeeping reports and account details                     |
| `documents.read`        | List company documents by fiscal year                            |
| `payroll.read`          | List and inspect payroll records                                 |
| `files.download`        | Download files when the matching read capability is also enabled |
| `bank-statements.write` | Prepare a bank statement form without saving it                  |

`files.download` requires an approved download folder.
`bank-statements.write` requires an approved bank-statement folder.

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
