# Lemonaid Agent Bridge

`lemonaid` lets coding agents read bookkeeping data and download documents from
one Lemonaid company through your signed-in Chrome session. Credentials stay in
Chrome, and the bridge only permits the capabilities and folders you approve.

It can also prepare a bank statement in Lemonaid's upload form. It never clicks
Save.

## Requirements

- macOS on Apple Silicon or Linux on x86-64
- Google Chrome
- A signed-in `https://lemonaid.lemontree.fi` tab that stays open while the CLI
  accesses Lemonaid
- The Finnish Business ID of the company you want to use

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

Choose the company, capabilities, and approved folders. A later install uses the
saved configuration as its defaults.

### 3. Load the Chrome extension

The installer prints the unpacked extension directory. Load it once in Chrome:

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Select **Load unpacked** and choose the printed extension directory.
4. Reload the signed-in Lemonaid tab.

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

`files.download` requires an approved export folder. `bank-statements.write`
requires an approved upload folder.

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

## Synchronize a bookkeeping archive

An existing empty directory or an archive that implements Lemonaid sync
contract version 2 can be synchronized in one command:

```sh
mkdir /absolute/path/to/archive
lemonaid sync --archive /absolute/path/to/archive
```

For an empty directory, the command verifies the live company identity before
materializing an embedded provider-neutral archive. It captures the full
available baseline and records exact checkpoints for later incremental runs.
Existing archives own their schema version, contract scripts, and ledger
replacement authorizations through `archive.json` and their state query.

Each catalog, calendar-month record, and fiscal-year ledger unit has immutable
source evidence and one SQLite transaction. A failed unit lives in
`sync/failed/` for inspection. A later invocation continues from successful
checkpoints. The command publishes portable outputs after all selected units
succeed and uses only Lemonaid read and download actions.

The archive directory must exist below an approved export root. The command
prints concise phase progress to standard error. Use `--json` for a stable
machine-readable result on standard output.

## Download files

Downloads require `files.download`, the matching read capability, and an
existing output directory under an approved export folder.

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
| A download is rejected           | Use an existing directory under an approved export folder  |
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
