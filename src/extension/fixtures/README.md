# Receipt persistence fixtures

All fixture values are synthetic or structural. No credentials, storage URLs,
private receipt values, company IDs, or uploaded bytes are included.

- `receipt-index.json`: expected key counts and SHA-256 of canonically ordered
  indexes computed by the deployed portal's `Wr` and `Lg` helpers, using the
  synthetic input fields included in each case. Covers Helsinki/New York/UTC,
  daylight-saving boundaries, leap dates, Unicode, punctuation and amounts.
- `receipt-save-shape.json`: allowlisted collection shapes and field names from
  separate purchase creation and additive attachment Save captures. Every
  document ID is replaced by `{id}`. The transport was Firestore WebChannel;
  direct REST commit acceptance is not established by these captures.

Source reference: portal 1.0.718, `main-JLYRJN23.js`, `annaUusiKuitti`,
`kopioiTosite`, `luoHakutiedotKuitille`, `lisaaTallennettavaKuittiBatchiin`,
`annaKuitinFirestoreUri`, and the PDF page-descriptor construction helpers.

The source writes the receipt, a history snapshot without `haku`, a processing
job using the history ID, and a folder mapping for new receipts. Local rendering
does not upload page images. Originals are saved with `kasitelty=false`; a job
owns subsequent processing. These fixtures do not establish successful backend
rendering or request-based live acceptance.
