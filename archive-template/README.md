# Company Bookkeeping Archive

This provider-neutral archive is synchronized from Lemonaid with:

```sh
lemonaid sync --archive /absolute/path/to/this/directory
```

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
