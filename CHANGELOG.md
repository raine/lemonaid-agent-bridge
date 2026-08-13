---
title: Changelog
description: Release notes for Lemonaid Agent Bridge.
---

## v0.1.0 (2026-08-12)

- Add a native host and unpacked Chrome extension for the Lemonaid customer
  portal.
- Bind every operation to one configured Finnish Business ID and the live
  signed-in customer scope.
- Read profiles, monthly accounting status, receipt categories, outgoing
  invoices and their detail subcollections, structured reports, and account
  drilldowns.
- Inventory outgoing-invoice customers, products, recurring invoices,
  histories, settings, and typeahead documents, including empty collections.
- Inventory financial statements, board minutes, and annual meeting minutes for
  every company fiscal year and download available versions.
- Inventory calculations, payrolls, employments, tax cards, files, and settings
  through the embedded payroll backend, with company-scoped record and file
  access.
- Mirror the portal's month-specific receipt and invoice search indexes and
  numeric report type identifiers.
- Separate visible receipts, purchase invoices, and payment records according
  to the portal's backend record types.
- Reuse the portal's Firebase ID and App Check sessions without exposing either
  token to the local client.
- Detect extension build changes during the native handshake, reload the
  unpacked extension, and reconnect open Lemonaid tabs.
- Reconnect extension ports after back-forward cache restores and consume
  expected Chrome disconnect errors.
- Follow the embedded payroll backend's collection pagination without adding
  query parameters rejected by partner-scoped sessions.
- Download receipt PDFs, invoice versions, invoice attachments, report PDFs,
  company documents, and payroll files into approved export roots with
  byte-count and SHA-256 verification.
- Pin portal version 1.0.710 and application bundle `/main-AV6PP6NU.js`.
- Add dry-run and confirmation-gated bank statement PDF preparation with
  approved-root, checksum, duplicate, and visible-form verification safeguards.
