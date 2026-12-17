---
title: Changelog
description: Release notes for Lemonaid Agent Bridge.
---

## v0.1.7 (2026-12-17)

- Refresh authorized fiscal-year ledgers after locking to capture post-close
  transactions and corrections. Existing archives refresh affected years once;
  no migration is required.
- Avoid false payroll inventory-change failures caused by IBAN display spacing.

## v0.1.6 (2026-12-17)

- Restore macOS and Linux release downloads and Homebrew updates.

## v0.1.5 (2026-12-17)

- Fix invoice inventory and catalog sync failing with HTTP 403.
- Fix receipt listings, receipt details, and bank-statement duplicate checks
  failing with HTTP 403.
- Refuse attachment uploads to unsupported receipt storage paths before uploading.
  Add these attachments in Lemonaid directly instead.

## v0.1.4 (2026-09-13)

- Preview or directly append and save a PDF on an existing bank statement by
  stable record ID while preserving its current attachments and accounting data.

## v0.1.3 (2026-09-12)

- Upload and save purchase PDF receipts or attach PDFs to existing purchase
  receipts after preview and explicit approval, with duplicate and existing-file
  checks. See [receipt saving](README.md#upload-and-save-purchase-receipts).

## v0.1.2 (2026-08-26)

- Fix: Interactive `lemonaid install` prompts insert pasted text once.
- Make the unpacked extension easy to select in Chrome, support a saved custom
  extension directory, and describe approved local folders in plain language.

## v0.1.1 (2026-08-26)

- Create and maintain a bookkeeping archive with one `lemonaid sync` command,
  including full baseline capture, incremental refreshes, verified downloads,
  integrity checks, portable exports, and restartable recovery.

## v0.1.0 (2026-08-12)

- Initial release
