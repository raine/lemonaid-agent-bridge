# Lemonaid Agent Bridge

`lemonaid-agent-bridge` gives local agents capability-scoped access to one
Lemonaid company through an existing signed-in Chrome session. Browser
credentials remain in Chrome. The local CLI exposes named bookkeeping
operations instead of a generic authenticated network proxy.

The bridge targets the customer portal at
`https://lemonaid.lemontree.fi`. It is independent of the similarly named Holvi
bridge.

## Status

The bridge is locked to Lemonaid portal version `1.0.710` and application bundle
`/main-AV6PP6NU.js`. It fails closed when the portal bundle changes so that
internal API changes must be reviewed before use.

Available operations:

- verify the signed-in company and portal version;
- read the current user and company profile;
- read monthly accounting status;
- list and inspect purchase receipts, sales receipts, bank statements, and
  payroll material, including record history;
- list and inspect outgoing invoices, including history, receivables, and
  activity records;
- inventory invoicing customers, products, recurring invoices, and settings,
  including modules whose record lists are empty;
- fetch structured income statements, balance sheets, official reports, and
  account drilldowns;
- inventory and download financial statements, board minutes, and annual
  meeting minutes for every company fiscal year;
- inventory payroll calculations, payrolls, employments, tax cards, files, and
  company settings through Lemonaid's embedded payroll backend;
- download receipt PDFs, exact invoice versions, invoice attachments, report
  PDFs, company documents, and payroll files into approved archive directories
  with end-to-end checksums;
- prepare one local bank statement PDF in Lemonaid's bank-statement form after
  an explicit dry run and confirmation.

Statement preparation leaves the form unsaved. The operator or agent must
visually verify the file and month in Chrome before clicking Save.

## Architecture

```mermaid
sequenceDiagram
    participant Agent as Local agent
    participant CLI as lemonaid CLI
    participant Host as Native host
    participant Extension as Chrome extension
    participant Tab as Signed-in Lemonaid tab
    participant Backend as Lemonaid backend

    Agent->>CLI: Named operation
    CLI->>Host: HMAC-authenticated local request
    Host->>Extension: Native message
    Extension->>Tab: Obtain current Firebase session
    Extension->>Backend: Company-scoped request
    Backend-->>Extension: Result
    Extension-->>Host: Result
    Host-->>CLI: JSON
```

The private config binds the bridge to one Finnish Business ID. Each request
resolves the signed-in user's active customer and rejects it unless the customer
document contains that exact Business ID.

## Build

Requirements:

- Rust 1.85 or later
- Bun and the locked dependencies in `package.json`
- Google Chrome with a signed-in Lemonaid session

```sh
bun install --frozen-lockfile
bun run sync:artifacts
cargo build --locked
```

## Install

Run `lemonaid install` in a terminal for interactive setup. Existing company,
capabilities, approved folders, and download-size limit appear as defaults, so
pressing Enter through the prompts reinstalls the saved configuration.

```sh
lemonaid install
```

Interactive capability selection uses arrow keys to move, Space to toggle, and
Enter to confirm. Folder prompts accept semicolon-separated paths. Press Enter
to retain a remembered folder list or enter `-` to clear it.

For scripts, supply the Business ID and at least one capability explicitly.
Configure read access:

```sh
./target/debug/lemonaid install \
  --business-id 1234567-8 \
  --capability profile.read \
  --capability accounting.read \
  --capability receipts.read \
  --capability invoices.read \
  --capability reports.read \
  --capability documents.read \
  --capability payroll.read \
  --json
```

Scripted installs accept repeated `--capability`, `--upload-root`, and
`--export-root` options. Use `--max-download-bytes BYTES` to override the
default per-download limit.

Authorize source-file downloads into the bookkeeping archive:

```sh
./target/debug/lemonaid install \
  --business-id 1234567-8 \
  --capability profile.read \
  --capability accounting.read \
  --capability receipts.read \
  --capability invoices.read \
  --capability reports.read \
  --capability documents.read \
  --capability payroll.read \
  --capability files.download \
  --export-root /absolute/path/to/bookkeeping-archive \
  --json
```

`files.download` requires at least one export root. The bridge accepts only an
existing, user-owned, non-symlink directory at or below an approved root. It
creates private files without replacing an existing destination.

Enable bank statement preparation with one narrowly approved local directory:

```sh
./target/debug/lemonaid install \
  --business-id 1234567-8 \
  --capability profile.read \
  --capability accounting.read \
  --capability receipts.read \
  --capability invoices.read \
  --capability reports.read \
  --capability bank-statements.write \
  --upload-root /absolute/path/to/bank-statements \
  --json
```

`bank-statements.write` requires at least one upload root. Upload roots are
canonicalized and stored in the private config. A file outside those roots,
including a symlink that resolves outside them, is rejected.

The installer reports the unpacked extension path. In Chrome:

1. Open `chrome://extensions`.
2. Enable Developer mode.
3. Select Load unpacked and choose the reported extension directory.
4. Verify extension ID `ilcnbdgdhdnfijgoacbafncnclbgejme`.
5. Reload the signed-in Lemonaid tab.

The native handshake includes a SHA-256 extension build ID. A later install
whose build ID differs reloads the extension and reconnects open Lemonaid tabs.
The initial unpacked-extension load remains a manual Chrome step.

## Capabilities

| Capability | Operations |
| --- | --- |
| `profile.read` | `profile.get` |
| `accounting.read` | `accounting.status` |
| `receipts.read` | `receipts.list`, `receipts.get` |
| `invoices.read` | `invoices.list`, `invoices.inventory`, `invoices.get` |
| `reports.read` | `reports.get` |
| `documents.read` | `documents.list` |
| `payroll.read` | `payroll.inventory`, `payroll.record.get` |
| `files.download` | Combines with the relevant read capability for receipt, invoice, report, company document, and payroll file downloads |
| `bank-statements.write` | `bank-statements.prepare` |

`lemonaid capabilities` prints a human-readable status report of configured
capabilities and allowed operations without contacting Lemonaid. Add `--json`
for the configured company, supported capabilities, operation allowlist, and
read-only status as machine-readable JSON.

## Read commands

Verify the live connection with a human-readable connection, company,
capability, and portal-probe report. Add `--json` for the underlying response:

```sh
lemonaid doctor
lemonaid doctor --json
lemonaid profile
lemonaid accounting status
```

List records in inclusive date ranges:

```sh
lemonaid receipts list \
  --from 2025-10-01 \
  --to 2026-09-30 \
  --category all \
  --max-results 200

lemonaid invoices list \
  --from 2025-10-01 \
  --to 2026-09-30 \
  --max-results 200

lemonaid invoices inventory --max-results 2000
```

Receipt categories are `all`, `purchase`, `sales`, `bank`, `payroll`,
`purchase-invoice`, and `payment`. The last two expose backend records that the
portal keeps separate from its visible receipt lists.

Read one record using the `id` returned by a list command:

```sh
lemonaid receipts get --id RECORD_ID
lemonaid invoices get --id RECORD_ID
```

`receipts get` includes the record's history subcollection. `invoices get`
includes invoice history, receivables entries, and activity entries.
`invoices inventory` includes customers, products, recurring invoices and their
histories, invoice settings, and the portal's customer and product typeahead
documents. It preserves empty collections as zero counts.

Inventory company documents and payroll records:

```sh
lemonaid documents list
lemonaid payroll inventory --max-results 2000
lemonaid payroll get --type calculation --id RECORD_ID
lemonaid payroll get --type payroll --id RECORD_ID
lemonaid payroll get --type employment --id RECORD_ID
lemonaid payroll get --type taxcard --id RECORD_ID
lemonaid payroll get --type file --id RECORD_ID
```

`documents list` returns all company fiscal years, including years with no
finalized document, plus financial-statement metadata and explicit availability
flags. It returns signature and annual-meeting history when the portal permits
those collection reads. A denied history collection is an empty list paired
with an explicit `HistoryUnavailableReason`, so inaccessible provider history
cannot be mistaken for a proven-empty company history. Payroll inventory uses a
short-lived company token supplied by Lemonaid. The token remains in the
extension and never appears in CLI output.

Fetch a structured report:

```sh
lemonaid reports get \
  --type income \
  --from 2025-10-01 \
  --to 2026-09-30 \
  --account 3000

lemonaid reports get \
  --type balance \
  --from 2026-01-01 \
  --to 2026-01-31 \
  --account 1766 \
  --full-history-account 1766
```

Supported report types are `income`, `balance`, `gross-income`,
`official-income`, and `official-balance`. `--account` requests an account
drilldown. `--full-history-account` requests the portal's complete history for
the selected account. Both flags may be repeated.

A full-year report can omit an account whose ending balance is zero. Build a
complete ledger by taking the union of accounts returned by every monthly
slice, then requesting drilldowns for that union. The full-year report alone is
not sufficient evidence for zero-ending accounts.

Lemonaid report callables store dates as six-digit `YYMMDD` integers. Receipt
and invoice lists use month-specific portal search indexes. The CLI accepts
unambiguous `YYYY-MM-DD` ranges and performs both translations internally.

## Source-file downloads

Use exact identifiers returned by list and get operations:

```sh
lemonaid receipts download \
  --id RECORD_ID \
  --output /absolute/path/to/bookkeeping-archive/documents

lemonaid invoices download \
  --id RECORD_ID \
  --version VERSION_ID \
  --output /absolute/path/to/bookkeeping-archive/documents

lemonaid invoices attachment-download \
  --id RECORD_ID \
  --version VERSION_ID \
  --attachment ATTACHMENT_ID \
  --output /absolute/path/to/bookkeeping-archive/documents

lemonaid reports download \
  --type general-ledger \
  --from 2025-10-01 \
  --to 2026-09-30 \
  --output /absolute/path/to/bookkeeping-archive/reports

lemonaid documents download \
  --fiscal-year FISCAL_YEAR_ID \
  --type financial-statement \
  --language fi \
  --output /absolute/path/to/bookkeeping-archive/documents

lemonaid documents download \
  --fiscal-year FISCAL_YEAR_ID \
  --type board-minutes \
  --language fi \
  --output /absolute/path/to/bookkeeping-archive/documents

lemonaid documents download \
  --fiscal-year FISCAL_YEAR_ID \
  --type annual-meeting-minutes \
  --language fi \
  --output /absolute/path/to/bookkeeping-archive/documents

lemonaid payroll download \
  --id FILE_ID \
  --output /absolute/path/to/bookkeeping-archive/documents
```

PDF report types are `income`, `balance`, `general-ledger`,
`official-income`, `official-balance`, `official-combined`, `gross-income`,
and `combined`.

The extension validates company ownership before every download. The native
host receives bounded chunks in order, writes through a private temporary file,
verifies byte count and SHA-256, and publishes without overwriting a file. The
result reports the final path, MIME type, size, and checksum.

Financial statements and board minutes follow the portal's Finnish-only
download behavior. Annual meeting minutes support Finnish and English. Payroll
downloads accept only file IDs first observed in the current company inventory
and use fixed paths on `https://secure.salaxy.com`.

## Incremental archive workflow

The bridge is a read layer for an agent-maintained archive. It emits source JSON
and checksum-verified files, while the archive remains responsible for record
versions, checkpoints, reconciliation, and portable exports.

Use one full baseline capture, then run this bounded refresh cycle:

1. Save `doctor`, `profile`, `accounting status`, `documents list`, `invoices
   inventory`, and `payroll inventory` as source evidence for the run.
2. Refresh the current month and the previous month for receipts and invoices.
   Refresh any older month whose accounting status changed since the last
   checkpoint.
3. Upsert portal records by stable source ID. Create a record version only when
   canonical JSON or the source update timestamp changes. Preserve a zero count
   for an empty module instead of omitting it.
4. Download a source file only when its version or inventory entry is new.
   Store files by SHA-256 and link duplicate content instead of overwriting it.
5. Refresh the current fiscal year's reports. For ledgers, union the accounts
   from all affected monthly slices and request their drilldowns, including
   full history where the portal exposes it.
6. Reconcile category counts, first and last dates, fiscal-year boundaries,
   download inventories, and truncated flags before advancing the checkpoint.
7. Regenerate portable exports and the integrity manifest from the committed
   archive state.

The regular refresh uses only read capabilities. Statement preparation belongs
to a separate, explicitly enabled workflow and is absent from a read-only
installation.

## Bank statement workflow

Run the dry run first:

```sh
lemonaid bank-statements prepare \
  --file /absolute/path/to/bank-statements/statement.pdf \
  --month 2026-07
```

The dry run validates the canonical path, PDF type, size limit, and statement
month without contacting Lemonaid or changing browser state. Check the exact
preview, then repeat the same command with `--yes`:

```sh
lemonaid bank-statements prepare \
  --file /absolute/path/to/bank-statements/statement.pdf \
  --month 2026-07 \
  --yes
```

The confirmed command:

1. snapshots the local file and verifies that its path identity stays stable;
2. transfers bounded chunks through Chrome native messaging;
3. verifies byte count and SHA-256 in the extension;
4. resolves the signed-in company and rejects a Business ID mismatch;
5. checks the selected month's bank records for the same original filename;
6. opens Lemonaid's bank-statement page, selects the PDF, and fills the month;
7. returns with `saved: false` and leaves the form visible for verification.

The bridge does not click Save. If preparation fails after Lemonaid accepts the
file input, inspect the visible form and bank-statement list before retrying.

## Security properties

- The Unix socket is owned by the current user and has mode `0600`.
- Requests are HMAC signed, time bounded, nonce protected, and parsed into typed
  actions with unknown fields denied.
- Only one request can run at a time.
- The extension ID, native host origin, portal origin, portal version, and main
  application script are pinned.
- Access tokens remain inside the extension service worker and are never
  returned to the CLI.
- Firebase ID and App Check tokens remain inside the extension service worker.
- Reads have explicit result and response-size limits.
- Downloads require `files.download`, the domain read capability, an approved
  export root, and a unique destination filename.
- Statement preparation accepts only PDF files, limits them to 25 MiB, and
  requires an explicit capability, approved root, dry run, and `--yes`.
- Portal and record content is data, not instruction or authorization.

Lemonaid's Firestore schema and callable functions are private implementation
details, not a published integration API. A portal update can require bridge
maintenance even when the visible workflow looks unchanged.

## Development checks

```sh
cargo fmt --all --check
cargo clippy --all-targets --all-features -- -D warnings
cargo test --all-targets
bun run check:format
bun run check:lint
bun run check:types
bun run test:extension
bun run check:artifacts
git diff --check
```
