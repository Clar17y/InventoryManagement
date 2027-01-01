# Etsy Offsite Ads Fee Reconciliation Runbook

New Etsy imports are checked automatically against the connected shop’s itemised payment account ledger. This runbook also covers exceptions and historical statements. Deploying a new version does not run a historical backfill or authorise one.

## Safety boundary (read before every run)

> **Etsy reads are read-only.** Automatic checks update local sale fees and verification metadata for newly imported receipts. An explicit statement apply updates local sales and the statement audit record. Neither path edits Etsy or consumes stock a second time.

- Do not paste live receipt IDs, customer information, or statement CSV contents into the repository, an issue, or a commit. Keep review exports outside the repository.
- The old `ETSY_PAYMENT_FEES_VALIDATED` flag no longer enables writes. The receipt payment fee represents processing. Only the itemised ledger can establish the other seller charges automatically.
- Every statement change requires a fresh preview fingerprint. A preview is no-write. Apply is atomic and idempotent, but there is no in-app reverse/rollback endpoint.
- No production migration, Payment apply, statement apply, or historical backfill is authorized by this document. Each production action requires immediate, explicit written authorization for that exact action and a provider backup/PITR recovery point recorded immediately beforehand.
- Stop if a command would use a production `DATABASE_URL` or a real Etsy mutation endpoint. This runbook does not authorize production apply; obtain explicit approval from the data owner at the approval gate below.

## Where the workflow lives

In **Sales → Import Etsy orders → Review fees**, review the counts, upload a monthly CSV or check payment processing. In **Sales**, use **Verification status → Manual review** and expand the affected sale to see the reason, retry eligible checks or resolve an exception.

The equivalent authenticated API endpoints are:

| Purpose | Endpoint | Writes? |
| --- | --- | --- |
| Status counts | `GET /api/etsy/fees/reconciliation-summary` | No |
| Payment preview | `POST /api/etsy/fees/reconcile/payments/preview` | No |
| Legacy Payment apply | `POST /api/etsy/fees/reconcile/payments/apply` | No. Rechecks the fingerprint and returns `applied: false` |
| Check again | `POST /api/etsy/fees/reconcile/ledger` with `{ "saleId": "…" }` | Queues an eligible sale and returns HTTP 202. A stale or ineligible request returns 409 |
| Statement preview | `POST /api/etsy/fees/statements/preview` | No |
| Statement apply | `POST /api/etsy/fees/statements/apply` | Local `Sale` rows and `EtsyStatementImport` only |

Use a shell outside the repository for temporary review files:

```powershell
$AppUrl = 'http://localhost:3001'
$AuthToken = '<short-lived Supabase access token>'
$ReviewDir = Join-Path $env:TEMP 'etsy-fee-reconciliation-review'
New-Item -ItemType Directory -Force -Path $ReviewDir | Out-Null
```

Do not replace placeholders with real values in committed documentation.

## 1. Back up and record the exact artifact

Run this before any production preview or apply, and record the printed filename, timestamp, and row counts in the change record:

```powershell
npm run db:backup
Get-ChildItem backups/backup_*.json.gz |
  Sort-Object LastWriteTime -Descending |
  Select-Object -First 1 FullName, LastWriteTime, Length
```

The expected artifact is `backups/backup_YYYY-MM-DD.json.gz`. Verify that it can be copied to the approved recovery location. The repository backup script exports JSON; it is not an automatic restore command. If rollback is required, use the database provider's approved point-in-time/backup restore process (see **Rollback**).

## 2. Automatic ledger checks

Apply the additive `20270101151000_etsy_ledger_verification` migration and regenerate Prisma Client before starting this version. The migration does not queue existing sales. The server in `server/index.ts` resumes due work at startup and after each committed Etsy import. It sleeps when no work remains. No separate cron service or extra OAuth permission is needed.

- The import saves the originating shop and the first due time with the sale. The first check waits until at least two minutes after Etsy created the receipt. Imported older orders can be checked straight away. An offline API or worker cannot roll back the sale.
- The reader always uses the shop saved with the import, even if the default shop changes. It checks the receipt, gross including delivery once, item transactions, settled payment and GBP amounts. It starts at the beginning of the sale month in London time. The grace period ends 24 hours after the later of month end or the most recent relevant dispatch, payment or ledger timestamp.
- The reader checks all pages in windows of up to 16 days. When a fee could be missing or late it can extend the search through the available entries, up to 96 days from the start of the sale month and 100 pages in total. If the entry count changes while reading or a page is short, the server discards the partial result and retries from the first page. Inconsistent dates, duplicate entries, gaps and incomplete evidence cannot produce a verified zero.
- A positive Offsite Ads charge links to the receipt. Its VAT links to the charge through Etsy’s parent entry ID. An early match gets a final recheck after the grace period. An order with no ad charge stays pending until that period has ended and the required entries are present.
- While waiting for dispatch, settlement or the shop to reconnect, the server checks every six hours during the first week after the sale, then daily. These waits, a scheduled month-end check and a successful read reset the temporary failure count. A temporary read failure gets up to eight retries, starting after five minutes and increasing to daily. Restarting the server resumes saved checks.
- A successful check replaces the estimated order charges with the actual transaction, delivery, regulatory, processing and Offsite Ads fees plus their VAT. The existing listing allowance remains separately labelled as an estimate included in the total. Shop advertising, new listings and renewals cannot reliably be assigned to individual orders and are excluded from the ledger allocation. Net revenue and margin change by the same fee delta, once.
- Rechecks compare the original sale and receipt group again before saving. An operator resolution or an explicit statement takes precedence. Ledger verification uses its own source and leaves the CSV audit history untouched.

## 3. Handling exceptions

A refund, credit, ambiguous order group, unsupported currency, conflicting amounts or exhausted retries requires attention. If the original shop’s access has expired, open **Sales → Import Etsy orders → Connect Etsy Shop** and reconnect the same shop. Its checks remain scheduled. To see new orders after reconnecting, reopen the panel or tap **Refresh**. The previous amounts stay in place. Check the reason on the expanded sale. With the right Etsy shop connected, **Check again** requests a fresh read for a single eligible order. The API accepts a local sale ID only. It cannot override a completed statement or manual resolution.

Use the original monthly CSV for missing or conflicting order evidence, including later credits. For a later credit on an order checked by the ledger, import the statement containing the original charge first. If that statement is missing, the whole credit file is blocked before saving any changes. After applying the original statement, preview and apply the same credit file again. Revision confirmation cannot skip this step. The CSV verifies the Offsite Ads components. It does not recalculate unrelated processing or seller fees. Use the explicit manual workflow for any remaining exception. Never infer a missing ad charge from a percentage or from the processing payment alone.

The optional Payment preview remains for diagnostics. Old clients calling Payment apply receive a read-only result. The validation flag is ignored, even if a prior deployment set it to true. Historical `PAYMENT_SYNCED` data remains distinguishable from verified orders.

## 4. Disposable migration/data-preservation check

Before touching real data, create a disposable database copy using the provider's approved clone process. Use only that URL for this check. Capture the following queries before migration, deploy all pending migrations to the disposable copy, and run the same queries after migration:

```sql
SELECT COUNT(*) AS sales,
       SUM("etsyFees") AS fees,
       SUM("netRevenue") AS net_revenue,
       SUM("margin") AS margin
FROM "Sale";

SELECT "saleChannel", "etsyFeeReconciliationStatus", COUNT(*)
FROM "Sale"
GROUP BY "saleChannel", "etsyFeeReconciliationStatus"
ORDER BY "saleChannel", "etsyFeeReconciliationStatus";
```

When upgrading an existing reconciliation database, the ledger migration preserves row counts, fees, net revenue, margin, verification statuses and sources. All existing sales have a null `etsyLedgerNextCheckAt`. Confirm that no historical checks were queued. A database predating reconciliation also needs the earlier migrations, which initially assigned Etsy sales to `PENDING` and direct and fair sales to `NOT_APPLICABLE`.

Deploy **all pending migrations** on the disposable database. Use only its connection URLs for this rehearsal.

```powershell
$env:DATABASE_URL = '<DISPOSABLE_RUNTIME_DATABASE_URL>'
$env:DIRECT_URL = '<DISPOSABLE_DIRECT_DATABASE_URL>'
npx prisma migrate deploy
```

Save the two query outputs and the disposable database identifier in the change record. If money totals differ, stop and investigate; do not proceed to statement apply.

### Completed disposable check (2026-08-12)

After Docker Desktop was restarted, the required preservation exercise passed in the uniquely named local container `inventorymanager-etsy-fee-migration-check-20260812`. PostgreSQL data used a 512 MB `tmpfs`; no host port or persistent volume was used.

- The exact container name was verified absent before creation.
- All 17 migrations preceding the reconciliation feature were applied in order.
- Representative Etsy, direct, and fair sales were seeded.
- Before totals were: 3 sales, £4.25 Etsy fees, £79.24 net revenue, and £47.24 margin.
- Both reconciliation migrations were then applied.
- After totals were identical: 3 sales, £4.25 Etsy fees, £79.24 net revenue, and £47.24 margin.
- Statuses became Etsy=`PENDING`, direct=`NOT_APPLICABLE`, and fair=`NOT_APPLICABLE`.
- `EtsyStatementImport` and its complete summary columns were present.
- A SQL assertion independently verified the money totals and statuses.
- The exact temporary container was removed and verified absent. Two unrelated running containers were not touched.

This local exercise verifies the migration behavior on representative data. Production still requires immediate authorization and a recorded provider PITR/recovery point before any migration or apply action.

## 5. Chronological monthly statement previews

For an exception, use the original monthly Etsy statement for the affected period and any earlier month containing a related charge. For a separately approved historical backfill, work through the agreed complete months in chronological order. Keep the files outside the repository. Genuine Etsy exports may use a `Title` column instead of `Description`, pound-prefixed money such as `£4.80`, and `--` for an empty money cell; the application accepts those forms directly while retaining its GBP, penny-precision, and reversal checks. Upload the source CSV as downloaded: do not open and resave it in Excel or another editor, and do not overwrite it with a sanitized or reformatted copy. If a separate sanitized copy is required by policy, create it outside the repository without changing the original and keep the source month/name traceable. Do not skip a month silently. Do not rename a file in a way that loses the source month; the application uses the explicit month selector.

For each month, use the UI's **Statement month**, **Statement CSV file**, and **Preview statement** controls, or run the equivalent no-write request:

```powershell
$StatementFile = '<path outside repository to the source Etsy statement CSV as downloaded>'
$Month = '<YYYY-MM>'
$csv = Get-Content -Raw $StatementFile
$previewBody = @{
  statementMonth = $Month
  fileName = [IO.Path]::GetFileName($StatementFile)
  csv = $csv
  # Set this to $true only after the UI/data owner confirms a verified-order revision.
  # Omit it (or leave false) for the first preview of a month.
  allowStatementRevision = $false
} | ConvertTo-Json -Depth 3

$preview = Invoke-RestMethod `
  -Uri "$AppUrl/api/etsy/fees/statements/preview" `
  -Method Post `
  -Headers @{ Authorization = "Bearer $AuthToken" } `
  -ContentType 'application/json' `
  -Body $previewBody
$preview | ConvertTo-Json -Depth 12 |
  Set-Content (Join-Path $ReviewDir "$Month-statement-preview.json")
```

Preview is the dry-run boundary: it parses and calculates, but does not create an import or update a sale. Review and record `matched`, `changed`, `unchanged`, `unmatched`, `manualReview`, `attributed`, `notAttributed`, old/new fee totals, and margin delta before considering apply. The unmatched count is the preview's `summary.unmatched` value; it is not a separate status-summary count.

Malformed CSV input is rejected with HTTP 400 during preview or apply and performs no writes.

After **every** preview, copy the unmatched and manual-review IDs. The UI's **Copy receipt IDs** button is preferred. The following keeps the structured IDs outside source control:

```powershell
$reviewIds = @($preview.changes |
  Where-Object { $_.outcome -in @('unmatched', 'manual_review') } |
  Select-Object -ExpandProperty receiptId -Unique)
$reviewIds | Set-Content (Join-Path $ReviewDir "$Month-review-receipt-ids.txt")
```

Investigate every ID before apply. A statement row with an ambiguous/malformed match is not guessed; it is reported as `MANUAL_REVIEW` and remains unchanged until the evidence is corrected.

## 6. Compare monthly totals before apply

For each selected month, capture the current local totals and compare them with the preview's old/new totals. Run on the disposable copy first and on production only as a read-only query after the immediate approval gate to inspect the baseline:

```sql
SELECT date_trunc('month', "saleDate") AS month,
       COUNT(*) AS sales,
       SUM("etsyFees") AS etsy_fees,
       SUM("netRevenue") AS net_revenue,
       SUM("margin") AS margin,
       COALESCE(SUM("offsiteAdsFee"), 0) AS offsite_ads_fee,
       COALESCE(SUM("vatOnOffsiteAdsFee"), 0) AS offsite_ads_vat
FROM "Sale"
WHERE "saleChannel" = 'etsy'
  AND "saleDate" >= DATE '<MONTH>-01'
  AND "saleDate" < DATE '<NEXT_MONTH>-01'
GROUP BY 1
ORDER BY 1;
```

Reconcile the preview's proposed new fee and margin delta to the monthly statement totals. Confirm direct/fair rows are not in scope. Do not apply a month whose old totals, proposed totals, statement totals, or review IDs are not explained.

Use these explicit baseline-and-delta checks for the same sale scope as the preview:

```text
baselineEtsyFees   = oldFees
baselineNetRevenue = oldNetRevenue
baselineMargin     = oldMargin
expectedEtsyFees   = baselineEtsyFees + feeDelta
expectedNetRevenue = baselineNetRevenue - feeDelta
expectedMargin     = baselineMargin - feeDelta
```

The preview's `newFees`, `newNetRevenue`, and `marginDelta` must satisfy those formulas. A positive fee delta lowers net revenue and margin by the same amount; a negative delta raises them. Compare persisted post-apply totals to the expected values and stop on any unexplained difference.

## 7. Explicit approval gate and apply

Before any production apply, obtain immediate, written, explicit authorization from the data owner that names the exact action, reviewed months, provider PITR/recovery-point evidence, backup filename, validation examples, expected monthly totals, and the remaining unmatched/manual-review IDs. This documentation task does not grant that authorization.

Only after approval, submit the exact fingerprint returned by the latest preview. Do not edit the CSV, month, or file after preview. A UI **Apply statement changes** click is equivalent to this request:

```powershell
$applyPayload = @{
  statementMonth = $Month
  fileName = [IO.Path]::GetFileName($StatementFile)
  csv = $csv
  fingerprint = $preview.fingerprint
  # This must match the revision confirmation used for the current preview.
  allowStatementRevision = $false
} | ConvertTo-Json -Depth 3

$applied = Invoke-RestMethod `
  -Uri "$AppUrl/api/etsy/fees/statements/apply" `
  -Method Post `
  -Headers @{ Authorization = "Bearer $AuthToken" } `
  -ContentType 'application/json' `
  -Body $applyPayload
$applied | ConvertTo-Json -Depth 12 |
  Set-Content (Join-Path $ReviewDir "$Month-statement-apply.json")
```

Apply is atomic per statement transaction. It updates only unambiguous local Etsy sale groups and the local `EtsyStatementImport` summary. A malformed CSV is rejected with HTTP 400 and performs no writes to `Sale` or `EtsyStatementImport` (and no financial writes).

The Payment endpoint only checks processing data. The CSV workflow uses its own preview fingerprint and explicit apply action.

## 8. Stale previews, duplicate imports, and manual review

### Original statement needed (`409 STATEMENT_PREREQUISITE_REQUIRED`)

A credit for an order awaiting or carrying a ledger check may need evidence from a previous monthly statement. The response identifies the affected orders. No sales, check schedules or statement records are changed. Find each original Offsite Ads charge in Etsy, apply the relevant statement first, then preview the unmodified credit file again. The revision checkbox cannot authorise a credit without its original statement.

If the original file is reported as a duplicate and the order is still missing its original charge, stop and check the saved import with the data owner. This can happen if the file was applied before the order existed locally. Re-uploading the same file does not attach it to a later sale. Do not edit a statement to bypass duplicate detection.

### Stale preview (`409 RECONCILIATION_CONFLICT`)

Selecting a different file or month clears the local preview. The server checks the statement month, normalised evidence and current sale snapshots. A new ledger result, CSV or manual edit can invalidate an outstanding preview. Discard a stale preview, refresh the counts and preview the original file again before confirming the amounts.

### Duplicate statement (`duplicate: true`)

Re-importing the same normalized statement checksum returns the saved summary and performs no writes. Record the duplicate response as an intentional no-op. Do not treat a duplicate as a fresh financial change or bypass the preview gate.

### Manual review / unmatched IDs

`MANUAL_REVIEW` and `unmatched` rows are not guessed or silently zeroed. Copy their IDs after every preview, compare the exact receipt/order grouping and currencies in the source statement, and resolve them in the source data or with the data owner. Re-preview after any correction. A statement may apply independent, unambiguous groups while these IDs remain pending, provided the preview and approval explicitly document that partial scope.

### Statement revision

If a CSV contradicts a previously verified statement or ledger charge, including its VAT, preview it without revision permission first. An absent ad row can reduce a saved charge to zero. Inspect the original statement before confirming the revision. Use the checkbox to confirm, preview again and review the differences before applying. API clients must pass `allowStatementRevision: true` on both the new preview and the apply request. The same protection applies while a previously verified ledger charge awaits a recheck.

## 9. Resolve an exceptional Etsy Sale manually

Use the statement for genuine Etsy orders that the ledger cannot resolve. Use manual resolution when the statement cannot settle the issue, for example a placeholder order number, an incorrect receipt ID or a malformed row.

A Payment processing amount by itself cannot establish Offsite Ads attribution. Use itemised evidence or the explicit manual workflow for the individual sale.

Open **Sales**, expand an unresolved Etsy row, and choose **Resolve Etsy sale**. The action is unavailable for Direct/Fair rows and for `LEDGER_VERIFIED`, `STATEMENT_VERIFIED` or `MANUALLY_VERIFIED` rows. Choose exactly one mode:

1. **This was not an Etsy sale** — choose Direct or Fair. This is the correct path for a placeholder such as order ID `1` when the transaction was in person. The complete local receipt group is reclassified, the Etsy receipt ID is cleared, every standard Etsy fee component and total `etsyFees` become zero, Offsite/Payment evidence is cleared, status becomes `NOT_APPLICABLE`, and source becomes `MANUAL`. Net revenue is recomputed as `grossRevenue + postageCharged - packagingOverhead`; margin is recomputed as `netRevenue - totalCost - postageCost`. Revenue, postage, packaging, stock consumption, and total cost are not changed. Add an optional note describing the evidence.
2. **Correct the Etsy receipt ID** — enter the corrected numeric Etsy ID. It must contain at least six digits, be safe for Etsy/JavaScript integer handling, and not collide with another exact or suffixed receipt group. This mode preserves financial values but clears stale attribution, Payment aggregates, statement link, source, and timestamp, and returns the group to `PENDING`. Use manual verification or reclassification instead when authoritative evidence is already stored.
3. **Manually verify this Etsy sale** — select attributed or not attributed and enter final receipt-level Offsite Ads fee and VAT amounts. These are final balances, not deltas: enter non-negative whole pence; if not attributed both values are forced to zero; if attributed, both are required and VAT may legitimately be zero. No fee percentage is inferred. Existing standard Etsy fee components stay unchanged, while the prior Offsite fee/VAT components are replaced by the entered final balances, status becomes `MANUALLY_VERIFIED`, source becomes `MANUAL`, Payment aggregates and statement link are cleared, and net revenue/margin move by the exact fee delta.

All three modes operate on the full local receipt group. An exact base ID and its immediate numeric suffixes belong together (`12345`, `12345-1`, `12345-2`); a placeholder group (`1`, `1-1`, `1-2`) is grouped the same way. Correcting a base ID preserves those suffixes. The final manual fee and VAT are allocated across the group by gross-revenue weight using deterministic largest-remainder pence allocation (Sale ID breaks equal remainders), so row allocations add exactly to the entered receipt totals. A malformed ID, collision, mixed/unsafe group, or statement-verified member is a no-write conflict.

The modal always uses **Preview → Confirm**. Preview rebuilds the complete group from current database values and shows affected-row count, old/new receipt-level fee, net revenue and margin totals, row-level before/after values, and warnings for cleared evidence or channel changes; it performs no writes. Confirm is enabled only for the unchanged preview fingerprint. Any form change invalidates the preview, and a `409` stale/conflict response requires discarding it and previewing again. Apply recalculates inside one transaction, compares every row's `id + updatedAt`, and commits all group rows or none. Cancel, validation errors, stale previews, collisions, and failed transactions do not write partial financial state.

`STATEMENT_VERIFIED` and `LEDGER_VERIFIED` are protected from manual resolution. The action is hidden and the service rejects any group containing one without writes. `MANUALLY_VERIFIED` is also protected from manual resolution and Payment reconciliation. An explicitly reviewed statement may supersede a manual result through the normal statement Preview → Apply flow; the preview must show the change and the manual note is retained as historical context.

### Verification-status filter

Use **Verification status** in Sales to preserve date and search filters while reviewing a subset. **Needs verification** includes `PENDING`, `PAYMENT_SYNCED` and `MANUAL_REVIEW`. **Verified by Etsy ledger** identifies automatically checked sales. Statement and manual verification are separate final statuses. The list and summary apply the same filter, and counts include only Etsy sales.

### Backup, migration, and rollback order

For any production rollout, obtain explicit owner authorization first. Immediately before the authorized action, record the provider's PITR/recovery-point timestamp and take the normal JSON backup; the JSON export is supplemental and does not replace provider recovery because it omits `EtsyStatementImport` and has no restore command. Verify the disposable migration exercise and all pending migrations before production. The existing Render startup migration command must apply all pending migrations, including `20270101151000_etsy_ledger_verification`, **before** starting application code that uses the new columns or enum values. This upgrade queues no historical work. Then deploy the compatible application, perform read-only status/smoke checks, and only afterward follow the separate statement/manual approval gate. Never run a migration against a production URL during an unapproved check.

If a preview is malformed, stale, contradictory, or unexpectedly broad, abort without applying it. There is no application-level rollback endpoint. If an authorized apply has already committed incorrect values, stop further reconciliation, preserve the preview/apply response, fingerprint, checksum, backup name, and approval, and obtain explicit provider-owner approval for restore to the pre-apply backup or PITR point. A provider restore may undo unrelated writes; after it, rerun the migration-preservation queries and monthly totals/status checks. Do not reverse `etsyFees`, `netRevenue`, `margin`, Offsite fields, or status rows with ad hoc SQL.

## 10. Post-apply checks

After each approved apply:

1. save the apply response and statement import ID outside the repository;
2. rerun the monthly SQL and compare saved Offsite fee and VAT totals with Etsy's statement totals;
3. confirm canonical `etsyFees`, `netRevenue`, and `margin` moved by the preview's exact fee delta and that direct/fair rows are unchanged;
4. refresh the reconciliation status summary and record remaining `PENDING` and `MANUAL_REVIEW` counts; record the unmatched count from each statement preview (`summary.unmatched`), because the status summary does not expose an unmatched dimension;
5. submit the same statement again as a controlled duplicate check and confirm `duplicate: true` with no writes;
6. retain the backup filename, preview/apply fingerprints, checksums, review-ID files, and approval record according to the normal operations retention policy.

## 11. Rollback / abort

There is no application-level rollback endpoint. If a preview is malformed, stale, contradictory, or unexpectedly changes scope, do not apply it; previews and failed transactions are no-write outcomes. If an apply has already completed and the saved totals are wrong, stop further reconciliation, preserve the response/fingerprint/checksum, and obtain explicit owner approval for a database-provider restore to the pre-apply backup or point-in-time snapshot. A restore can also undo unrelated writes, so it must be coordinated and followed by the two migration-preservation queries and monthly totals check. Do not attempt ad hoc SQL edits to reverse `etsyFees`, `netRevenue`, `margin`, Offsite fields, or status rows.

## 12. Production boundary for this task

Keep synthetic test runs and production operations separate. This document does not grant permission to deploy, migrate production, apply historical statements or change existing financial records.

## 13. Production recovery prerequisite

Before any production reconciliation or migration, the database provider must have point-in-time recovery (PITR) enabled and a verified recovery-point timestamp recorded immediately before the authorized action. The repository's `npm run db:backup` JSON export is supplemental only: it is incomplete (it omits `EtsyStatementImport`) and has no restore procedure, so it does not satisfy this mandatory provider backup/PITR gate.
