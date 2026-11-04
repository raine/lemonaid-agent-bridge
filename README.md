# Lemonaid Agent Bridge

`lemonaid` lets coding agents read bookkeeping data and download documents from
one Lemonaid company through your signed-in Chrome session. Credentials stay in
Chrome, and the bridge only permits the capabilities and folders you approve.

It can upload and save purchase PDF receipts and attach PDFs to existing
purchase receipts after explicit authorization. Bank statement preparation uses
Lemonaid's visible form and stops before Save.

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

| Capability                   | Allows                                                           |
| ---------------------------- | ---------------------------------------------------------------- |
| `profile.read`               | Read the active user and company profile                         |
| `accounting.read`            | Read monthly accounting status                                   |
| `receipts.read`              | List and inspect receipts and related records                    |
| `receipts.write`             | Upload and save a purchase receipt, with `receipts.read`         |
| `receipts.attachments.write` | Attach a PDF to a purchase receipt, with `receipts.read`         |
| `invoices.read`              | List and inspect outgoing invoices                               |
| `reports.read`               | Read bookkeeping reports and account details                     |
| `documents.read`             | List company documents by fiscal year                            |
| `payroll.read`               | List and inspect payroll records                                 |
| `files.download`             | Download files when the matching read capability is also enabled |
| `bank-statements.write`      | Prepare a new form or save a PDF to an existing statement         |

`files.download` requires an approved download folder. Each PDF upload
capability requires an approved upload folder. Enabling `bank-statements.write`
does not enable purchase receipt or attachment saving.

Inspect the active configuration with:

```sh
lemonaid capabilities
lemonaid config-path
```

Run `lemonaid install` again to change the company, capabilities, or approved
folders.

## Common commands

| Task                      | Command                                                            |
| ------------------------- | ------------------------------------------------------------------ |
| Bookkeeping archive sync  | `lemonaid sync --archive /absolute/archive/path`                   |
| Company profile           | `lemonaid profile`                                                 |
| Monthly accounting status | `lemonaid accounting status`                                       |
| Receipts                  | `lemonaid receipts list`, `get`, `download`, `create`, or `attach` |
| Outgoing invoices         | `lemonaid invoices list`, `inventory`, `get`, or `download`        |
| Reports                   | `lemonaid reports get` or `download`                               |
| Company documents         | `lemonaid documents list` or `download`                            |
| Payroll                   | `lemonaid payroll inventory`, `get`, or `download`                 |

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

Enable `receipts.read` plus `receipts.write` for creation, or `receipts.read`
plus `receipts.attachments.write` for attachments. Approve the PDF folder with
`lemonaid install --statement-folder /absolute/path/to/receipts` or
`--upload-root`. Keep exactly one signed-in Lemonaid tab connected while using
these commands.

Start with a read-only preview:

```sh
lemonaid receipts create \
  --file /absolute/path/to/receipt.pdf \
  --date 2026-09-12 --amount 12,34 --payment-source personal \
  --note "Office supplies"
```

Use `--payment-source company` for company funds. The note is optional. The
preview parses the local PDF and checks the configured company and receipt
inventory without uploading or saving. Review the file checksum and page count,
company, purchase details, VAT default, and any duplicate matches.

To authorize both upload and save, add
`--yes --authorization TOKEN_FROM_PREVIEW` to the unchanged command.
The token is single-use, expires
after ten minutes, and is lost when the extension restarts. Changes to the
file, requested details, approval flags, target, tab, company, or checked
receipt records require a fresh preview.

A same-date, same-amount match blocks creation. To proceed deliberately, obtain
a new preview with `--allow-duplicate`, then authorize that preview. An
incomplete duplicate search blocks creation and cannot be overridden. Another
user can still create a matching receipt after the check.

### Input limits

- Amounts must be positive and no greater than 999999.99, with at most two
  decimal places using a point or comma.
- Dates must be valid calendar dates from 48 months in the past through 12
  months in the future. Calendar dates use Chrome's local timezone.
- PDFs must have a `.pdf` extension, fit the approved size limit (maximum 25
  MiB), contain 1 to 100 pages, and pass local parsing. Encrypted PDFs, forms
  and some other interactive features, unsupported page structures, and
  malformed content are refused before upload. Passing these checks does not
  guarantee that Lemonaid can render every page.

PDF parsing has an 8-second CPU limit, a 12-second elapsed-time limit, and a
512 MiB Rust-heap allocation limit. The allocation limit does not cap total
process memory or provide a security sandbox.

Local file preparation has a 45-second total limit, including folder checks,
reading and parsing the PDF, transferring it to Chrome, and checking that the
file has not been replaced. Slow Chrome transfers can exhaust this limit. An
incomplete transfer does not start a server upload. See
[Troubleshooting](#troubleshooting) for folder-access and cleanup failures.

### Attach to an existing purchase receipt

```sh
lemonaid receipts attach \
  --id RECORD_ID --file /absolute/path/to/attachment.pdf
```

Review the target and its existing files. If it already has attachments, obtain
a new preview with `--allow-existing-attachments` before authorizing the
addition. Add `--yes --authorization TOKEN_FROM_PREVIEW` to the unchanged
command to save.

Only unlocked, undeleted purchase receipts (`type=tosite`) are supported.
Purchase invoices, payments, sales, bank statements, and payroll records are
unsupported. The bridge also refuses receipts with fields it cannot preserve or
changes that would require another accounting action. Attachments preserve
notes, accounting fields, existing files, page associations, and deletion
flags. The addition must not require renumbering existing pages. Use Lemonaid
directly when the bridge refuses an unsupported record.

### Results and interrupted operations

| Result                                                     | Meaning                                                                                              |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `originalUploaded: true`                                   | Storage confirmed the uploaded PDF's identity, size, and checksum.                                   |
| `receiptCommitted: true`                                   | The save was acknowledged or confirmed by recovery checks.                                           |
| `saved: true`                                              | The bridge read the receipt and this operation's history entry back from Lemonaid and verified them. |
| `saved: false`                                             | No save was submitted, or Lemonaid definitively rejected it.                                         |
| `saved: null`                                              | The bridge could not verify the outcome. Do not assume failure or success.                           |
| `processingVerified: false`, `processingStatus: "unknown"` | The bridge has not verified completion of Lemonaid's PDF rendering and other processing.             |

Saving uploads the PDF and writes the receipt, its history, and a processing
request. An uploaded PDF can remain on the server even if saving fails. The
bridge never automatically retries uploads or writes, and never deletes files
or records to undo a failed operation.

After a partial or uncertain operation, a persistent local journal blocks new
uploads, including after a restart. Keep the returned operation, receipt,
original, and history IDs. A later preview can check whether the earlier save
succeeded without uploading or saving again. If it confirms that save, the
result identifies the earlier operation and says the newly requested operation
was not executed.

If recovery cannot verify the save, new uploads remain blocked. Inspect the
identified receipt in Lemonaid and contact the bridge maintainer. Do not clear
the journal or repeat the write blindly.

## Bank statements

### Prepare a new statement

Run a dry run first:

```sh
lemonaid bank-statements prepare \
  --file /absolute/path/to/statement.pdf \
  --month 2026-07
```

Check the preview, then repeat the command with `--yes`. The bridge opens the
bank-statement page, selects the PDF, fills the month, and stops. Verify the
company, file, and month in Chrome before clicking Save.

### Append to an existing statement

Use the statement's stable record ID:

```sh
lemonaid bank-statements append \
  --id RECORD_ID \
  --file /absolute/path/to/additional-statement.pdf \
  --month 2026-07
```

The preview reads only the specified statement for the configured company. If
its storage path is not supported by the save contract, the bridge refuses
before uploading; add the attachment in Lemonaid directly instead.

The preview reports the canonical PDF path, filename, size, SHA-256 checksum, record ID, statement
month, and active attachment count. It does not upload or save the PDF. The
command rejects a filename already used by an existing attachment. Existing
attachments do not include checksums, so the preview cannot detect an identical
file with a different name.

After checking the preview, repeat the same command with `--yes`. The bridge
rechecks the PDF and statement, then uploads and saves the PDF while preserving
existing attachments and accounting fields. Treat the operation as successful
only when the result contains `saved: true`.

If an upload or save has a partial or uncertain result, the PDF may remain on
the server and the bridge blocks further uploads. Do not retry. Keep the
returned operation, original, and history IDs, inspect the statement in
Lemonaid, and contact the bridge maintainer.

## Troubleshooting

| Problem                          | What to do                                                   |
| -------------------------------- | ------------------------------------------------------------ |
| Chrome connection is unavailable | Open and reload the signed-in Lemonaid tab                   |
| The wrong company is active      | Switch to the configured company and run `lemonaid doctor`   |
| A capability is missing          | Run `lemonaid install` and enable it                         |
| An archive path is rejected      | Approve its parent with `lemonaid install --download-folder` |
| A download is rejected           | Use a directory inside an approved download folder           |
| A sync fails                     | Preserve and inspect `sync/failed/`, then rerun the command  |
| The extension does not connect   | Reload the unpacked extension and the Lemonaid tab           |

### Receipt folder access and timeouts

All configured upload folders must be readable, even when the selected PDF is
in a different approved folder. On macOS, check Files and Folders permissions
under System Settings → Privacy & Security if the helper cannot access a
protected folder. Access from a terminal does not establish access for the
Chrome-launched helper.

If an error says a receipt worker is still stopping, wait for cleanup. New
receipt operations are blocked until it exits. If cleanup does not finish,
inspect the bridge and OS permission state before restarting the bridge. Do not
automatically retry the command or grant permissions to release an uninspected
stalled process. Preserve any unresolved operation journal.

## Security summary

- Lemonaid credentials and authentication tokens stay inside Chrome.
- Every request is restricted to the configured Finnish Business ID.
- Capabilities limit which operations the bridge accepts.
- Downloads and uploads stay within explicitly approved folders.
- Downloads never replace existing files.
- Receipt uploads and saves require a preview and explicit authorization.
- Bank statement form preparation leaves Save to you. Confirmed append uploads
  and saves the PDF while preserving existing attachments and accounting fields.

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
