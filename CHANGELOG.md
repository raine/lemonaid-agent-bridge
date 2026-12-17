---
title: Changelog
description: Release notes for Lemonaid Agent Bridge.
---

## Unreleased

- Fix: Invoice inventory uses the current customer, product, and typeahead
  paths so catalog sync does not query obsolete collections that return HTTP 403.
- Fix: Receipt listings, receipt details, and bank-statement duplicate checks
  use the current Lemonaid receipt collection instead of failing with HTTP 403.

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
