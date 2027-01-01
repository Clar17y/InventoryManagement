# Savvy Hampers Inventory Manager

Mobile-first inventory, costing, and margin tracking for a hamper / kit business (built for an Etsy seller).

## Features

- Lot-based inventory with expiry dates and FIFO allocation
- Barcode scanning (camera or handheld scanner input) for fast stock entry
- Purchase receipt photos with on-device text recognition and a stock draft to review
- Per-order Etsy import results with stock explanations, substitutions and retries
- Hamper definitions with category-based requirements and real-time "can make" availability
- Sales recording with automatic stock consumption and margin calculation (including Etsy fees)
- Business expenses tracking (packaging, ads, postage, etc.)
- Analytics dashboards plus low-stock / expiring alerts
- Optional Etsy integration to sync listing inventory (real mode or mock mode for dev)
- Historical import from spreadsheets (sales + expenses)

## Tech Stack

| Layer | Technology |
|---|---|
| Frontend | React + Vite + TypeScript + TailwindCSS |
| Backend | Express + TypeScript |
| Database | PostgreSQL |
| ORM | Prisma |
| Auth | Supabase (magic links) |
| Barcode | html5-qrcode |
| Receipt scanning | Tesseract.js with locally served English language data |

## Quick Start (Development)

### Prerequisites

- Node.js 20.19+ or 22.12+ (22 or 24 recommended)
- PostgreSQL database (Neon works well)
- Supabase project (Auth)

### Setup

```bash
npm install
cp .env.example .env

npm run db:generate
npm run db:migrate

npm run dev
```

### URLs

- UI: `https://localhost:3000`
- API: `http://localhost:3001` (proxied via `/api` from the UI)

Note: the dev UI uses a self-signed HTTPS cert (so barcode scanning works from mobile devices on your LAN). You may need to accept the certificate warning on the device/browser.

## Environment Variables

See `.env.example` for the full list. Minimum required for local dev:

- `DATABASE_URL` and `DIRECT_URL` (Postgres)
- `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` (Supabase Auth)

Optional:

- `ETSY_MODE=mock` to run without Etsy credentials
- `ETSY_API_KEY` and `ETSY_REDIRECT_URI` for real Etsy integration
- The Etsy connection already requests `transactions_r`. No extra token is needed for ledger checks. The retired `ETSY_PAYMENT_FEES_VALIDATED` flag has no effect.

## Auth

All `/api/*` endpoints (except `/api/health` and the Etsy callback) require a Supabase access token (`Authorization: Bearer <token>`). The frontend sends this automatically after login.

For local development only, you can bypass auth by setting either:

- `DEV_BYPASS_AUTH=true` (server-only), or
- `VITE_DEV_BYPASS_AUTH=true` (client + server)

## Production (Single Server)

The Express server can serve the built frontend from `dist/`. Generate Prisma Client and apply pending migrations before enabling the new server. The receipt import uses `20270101133700_add_stock_receipt_import` to recognise retries of the same draft. Migration `20270101151000_etsy_ledger_verification` adds the automatic check schedule and verification fields without changing historical fees. Include the entire `dist/ocr/` directory in the deployment. The scanner loads those assets only when a photo is selected.

```bash
npm run db:generate
npx prisma migrate deploy
npm run build
npx tsx server/index.ts
```

Then open `http://localhost:3001` (or set `PORT` to choose a different port).

## Scripts

| Command | Description |
|---|---|
| `npm run dev` | Start UI + API in development mode |
| `npm run build` | Typecheck + build the frontend |
| `npm run lint` | Lint |
| `npm test` | Run tests (watch) |
| `npm run test:run` | Run tests (CI mode) |
| `npm run db:migrate` | Run Prisma migrations |
| `npm run db:studio` | Open Prisma Studio |
| `npm run db:backup` | Run DB backup script |

## Documentation

- `docs/IMPLEMENTATION_PLAN.md` (design and technical spec)
- [`docs/ETSY_OFFSITE_FEE_RUNBOOK.md`](docs/ETSY_OFFSITE_FEE_RUNBOOK.md) (safe preview, approval, and historical statement workflow)
- [`docs/superpowers/specs/2026-08-11-etsy-offsite-fee-reconciliation-design.md`](docs/superpowers/specs/2026-08-11-etsy-offsite-fee-reconciliation-design.md) (Etsy Offsite Ads reconciliation design)
- `docs/PROGRESS.md` (development notes / handoff)

### Importing sales and stock

In **Sales → Import Etsy orders**, check what you paid for postage. Failed orders stay in the list. Tap the category in a stock warning to inspect recorded stock, then add any unrecorded purchase or choose the stock actually packed. A substitution covers the whole requirement, including any original stock used. Retry the affected order. **Historical orders only** skips stock checks and deductions and requires confirmation.

In **Stock → Add Stock → Scan receipt**, take a photo, choose an image or paste the receipt text. Check the product, quantity in stock units and final price for each line. For an unmatched purchase, search by name, scan a barcode with the camera or focus the product field and use a handheld scanner. A line for two teas costing £3 together should show a quantity of 2, £3.00 total and £1.50 each. Check discounts and ignored lines against the original before saving.

The photo stays in the browser. The app looks up candidate product names in its own catalogue. Only confirmed lines create lots. Saving the same draft again is safe after an interrupted response. A new scan starts a new draft, so check existing stock before rescanning. The scanner does not create a separate expense or store a copy of the receipt.

### Etsy Offsite Ads fee reconciliation

New single and batch Etsy imports queue fee checks in the sale transaction. The server reads the connected shop’s ledger in the background, including the VAT linked to each fee. The fee estimate uses the item subtotal and adds delivery once. When verified, the order uses Etsy’s actual charges plus the existing listing estimate, shown separately. Shop-wide and renewal charges stay separate.

Open **Sales → Import Etsy orders → Review fees** for counts and the monthly CSV fallback. **Verified by Etsy ledger** identifies completed checks. The app waits until 24 hours after the UK month ends or the latest relevant posting, whichever is later, before confirming there was no Offsite Ads fee. Expand an order needing attention for its reason and **Check again**. Refunds and ambiguous evidence can still require a statement or manual check. Payment-only results are diagnostic. See the [fee reconciliation runbook](docs/ETSY_OFFSITE_FEE_RUNBOOK.md) for rollout and recovery.

## License

MIT
