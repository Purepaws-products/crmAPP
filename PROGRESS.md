# Accounts module: progress

In-house-accountant module for Kochin Jerky (INR, Kerala, GST **composition**). Lives at `/accounts`.

## Decisions
- One business; tables live in the existing `data/crm.db` (prefix `acc_`), so the existing backup covers them.
- Stack follows the app: Express router `server/acc-routes.ts` → `/api/accounts`, logic in `server/accounts.ts`, schema in `server/acc-schema.ts` (called from `db.ts` migrate), types in `shared/accounts.ts`, hooks in `src/accounts-api.ts`, UI in `src/pages/AccountsPage.tsx` (tabs via `?tab=`).
- Money is integer **paise** everywhere (API included). FY runs April–March.
- Ledger is immutable: SQLite triggers block UPDATE/DELETE on journals, lines and audit. Corrections are reversals (each journal can be reversed once). The lock date (`settings.acc_lock_date`) is enforced by a trigger and in code.
- Audit trail is hash-chained (`verifyAudit`). The actor is always 'owner' because sign-in is a single shared password.
- GST composition: there is no ITC, so GST on purchases goes into cost and tax on turnover is an expense (5900) with the liability in 2100. Prep for CMP-08 (quarterly) and GSTR-4 (annual) replaces GSTR-1/3B.
- Sales and purchase documents: auto-post from existing Woo orders, Zoho invoices and Purchases (`source`, `source_ref` on journals). Accounts makes invoices only for anything else.
- Banks: HDFC parser first, plus a generic fallback. The live-bank adapter is an interface only (Account Aggregator via Setu/Finvu comes later).
- No skill installed. finance-manager is a generic Python/pdfplumber script with no Indian bank parsers and no categorization logic.

## Done
1. Ledger core: chart of accounts (default chart for food manufacturing on composition), journals, reversal, trial balance, account ledger, opening balances, period lock, audit trail, and the UI. Tests: `server/accounts.test.ts`.
2. Statement import: bank accounts (codes 1100–1199), CSV/TXT/PDF upload (pdfjs-dist; PDF password used once, never stored), HDFC parser + generic header-keyword reader + text-layout reader (debit/credit from balance movement), running-balance check, dedupe by file sha256 + line fingerprint (date|dr|cr|balance), originals kept in `uploads/statements`, `BankFeed` adapter + `ingestLines` in `server/acc-bank.ts` for Account Aggregator later. Tests: `server/acc-bank.test.ts` (synthetic data). Excel .xls/.xlsx must be saved as CSV for now.

3. Categorisation: `server/acc-rules.ts`. Built-in rules for common Indian narrations (Razorpay, couriers, Meta/Google ads, KSEB, bank charges, GST/TDS payments). Learned rules come from corrections via `counterparty()`, which extracts the name from UPI/NEFT/POS narrations; a correction re-applies to similar unposted lines. Bulk set/ignore/post. Posting is one journal per line (`source=bank`, `source_ref=line:<id>`). Undo reverses the journal on the original date, or today if that date is locked. Rules tab in the UI. Tests: `server/acc-rules.test.ts`.

4. Reports: `server/acc-reports.ts`. P&L (sales, COGS, gross profit, other income, opex, net), balance sheet (no closing entries; earlier-year profit shown as "P&L b/f"), direct-method cash flow (split by the counter-lines of cash/bank journals; operating/investing/financing), with columns by week/month/FY quarter/FY year (`splitPeriods` in shared). Each report carries self-checks (BS balances, cash ties to the ledger). Reports tab is the default. Tests: `server/acc-reports.test.ts`.

5. Reconciliation: `server/acc-recon.ts` with the `acc_recon` link table (bank line ↔ ledger line; posted lines are linked automatically). Suggestions match amount and direction within ±7 days, with text overlap breaking ties. Auto-match only takes unique matches within 3 days. The reconciliation statement covers statement balance, bank-only lines, book-only entries and an unexplained difference that should be 0. Opening-balance and reversed journals are left out. Reconcile tab. Tests: `server/acc-recon.test.ts`.

6a. Parties, invoices and bills: `server/acc-docs.ts`. Invoices are bills of supply (no GST, numbered `BOS/26-27/0001`). Supplier bills store GST per line but book it as cost (no ITC). HSN on lines. Payments carry TDS (customer deducted → 1400 TDS receivable; we deducted → 2110 TDS payable). Void reverses the document and its payments. Ageing buckets by due date (paid amounts are as of now). "Sales & bills" tab. Tests: `server/acc-docs.test.ts`.

6b. Auto-posting: `server/acc-autopost.ts`, idempotent via the `acc_autopost` fingerprint table (a change means reverse and re-book). It runs when the Accounts page opens and from the Sync button, starting at the "books start" date (`acc_autopost_from`, set in Opening & lock). Paid website/WhatsApp orders go to 1210 gateway clearing; COD goes to 1220. Zoho, offline, direct, credit and unpaid orders become bills of supply for the customer. Pending orders are skipped. Cancelled or refunded orders are reversed. Purchases become supplier bills by item category (meat/spice → 5000, pouch/label/box → 5010, gas → 5420, courier → 5100). Deleted purchases void their bill. Tests: `server/acc-autopost.test.ts`.

6c. Expenses: `server/acc-expenses.ts`. Direct expenses (Dr category, Cr paid-from: bank, cash, card or owner capital) with GST noted. Receipt attachments (photo/PDF, sniffed by bytes, stored in `uploads/receipts`) on expenses and on invoices/bills. Void reverses. Tests: `server/acc-expenses.test.ts` (HTTP end-to-end).

6d. Fixed assets: `server/acc-assets.ts`. Register, WDV (IT Act block rates in `WDV_RATES`) or SLM, half-year rule (<180 days), posted per asset per FY on 31 Mar (`acc_depreciation`); can book the purchase too.
6e. Budgets: `server/acc-budgets.ts`. Monthly budget per income/expense account, budget vs actual grid, fill from last year +x%. "Assets & budgets" tab. Tests in `server/acc-assets.test.ts`. Not done: asset disposal.

7. GST & TDS prep: `server/acc-tax.ts`. CMP-08 per quarter: turnover from sales accounts × composition rate (setting `acc_comp_rate`, default 1% for manufacturers), CGST/SGST split, due on the 18th. A "Book tax" button posts Dr 5900 / Cr 2100. Out-of-Kerala order check (orders.state). GSTR-4: quarters, inward supplies by supplier GSTIN (IGST if the state code is not 32), unregistered totals, HSN summaries, ₹1.5 cr limit warning. TDS: deducted by month/section with due dates, deductee list for 26Q, deposited vs payable, threshold and missing-PAN warnings; TDS received for 26AS. The UI banner says these are prep figures for the CA, not filings. Tests: `server/acc-tax.test.ts`.

8. Insights and exports: `server/acc-insights.ts` covers the plain-language summary, MoM/YoY/FY-to-date, a 12-month trend, top categories and vendors (90 days vs the 90 before), recurring payments (3 or more, regular gap, similar amount), anomalies (more than 4× the category median), possible duplicates (bank and bills) and cash runway. `server/file-writers.ts` has dependency-free ZIP, XLSX and PDF writers (PDFs use Helvetica, so ₹ prints as "Rs."). `server/acc-exports.ts` exports any report as XLSX or PDF, plus the CA year-end packet: a ZIP with a 21-sheet workbook, statement PDFs, original bank statements and receipts. The Insights tab is the default. Tests: `server/acc-insights.test.ts`.

9. Company books (7 Dec 2026): the business is an OPC private limited company. The chart uses 3000 Share capital and 2210 Director's loan account (liability, key `director_loan`). Older charts are migrated in `ensureChart`: capital is renamed, 2210 is added, and Drawings is archived if unused. The TDS note is written for a company. Bank lines dated before the books start (1 Apr 2026) are imported as `ignored` history, because the opening balance covers them (`ignoreBeforeStart` in `server/acc-bank.ts`, also run when the start date is set).

10. Monthly statement tab (default tab, 10 Dec 2026): `server/acc-statement-view.ts` + `src/pages/AccountsStatements.tsx`. Upload a PDF/CSV (the first upload creates the bank account), then see each month straight from the bank lines, before anything is posted. Includes a plain-words summary, comparison with the month before (a part month is compared with the same days), categories, payees, largest transactions and daily balance. "Sort these names" sets a category per payee for all months and saves a rule. It flags gaps in the running balance between months and the last full month if it isn't uploaded. Tests: `server/acc-statement-view.test.ts`.

## Next (ideas, not started)
- Settle an invoice or bill straight from a bank line (today: record the payment on the document, then match the line in Reconcile).
- Asset disposal; RCM inward supplies in CMP-08; Excel (.xls/.xlsx) statement import; more bank-specific parsers (SBI/ICICI/Axis/Federal use the generic reader today).
- Account Aggregator feed: implement `BankFeed` in `server/acc-bank.ts` (Setu/Finvu) and call `registerFeed`.
- Per-user audit names once the app has user logins (actor is 'owner' today).

## Open questions
- None. Settled 7 Dec 2026: purchase prices include GST (booked as full cost); no separate shipping income (order totals go to Sales).
- Auto-posting stays off until the books start date is set (Opening & lock). Moving that date later reverses anything booked before it.

# Content studio video: progress

Brief: [docs/Content-Studio-Video-Build-Brief-v3.md](docs/Content-Studio-Video-Build-Brief-v3.md). Built on branch `video-studio`; nothing reaches `main` (live) without the owner's say-so.

## Decisions (owner, 21 Dec 2026)

- Google Flow (free) is fine for brand content; the owner already uses it by hand.
- Paid video only for product promotions and launches; daily posts use the free tier. Paid needs a per-generation click with an estimate, a daily cap per provider (default $2), and never runs as a fallback from free.
- Auto runner (Claude in Chrome): approved 21 Dec as semi-automatic. The owner opens Flow in Chrome and starts the run with one saved instruction in the Claude extension, PC on. Reference pictures sit in a local folder (C:\KochinJerky\Flow\refs).
- Trend ideas: the owner types them in from what they see on Reels and Shorts; no trend scraping. Claude may add its own ideas.
- Pictures should later run on the same engine as video (idea, plan, made in Chrome or by hand, approve).
- Queue timeout 6 h; a shot goes back to by-hand after 3 failed Auto tries (constants in shared/video.ts).
- Reels go to Instagram by direct (resumable) upload, with an approve step before anything posts.
- Content to make: ad content, daily stories, viral infographic-style cartoon shorts. Vlogs, recipes and travel videos are shot by hand and uploaded as finished videos.
- Character descriptions and video rules live in the brand kit (JSON in settings), so phase 1 needs no database migration. Character sheets are library pictures of kind `character`, labelled with the name.

## Done

- **Phase 1 (21 Dec):** characters and video rules.
  - Brand kit: `characters` (name, look, personality, never_changes, up to 6 sheet refs, main sheet first) and `video_rules`. Suggested cast and clay stop-motion rules, to be edited. Older saved brands load with them.
  - Library kind `character`. Brand guide: Video and Characters cards; each character can upload sheets, pick from the library, copy a sheet prompt for the free Gemini app, or make one with the image AI (stored as that character).
  - Sheet prompt: high-quality, high-definition isolated graphic on plain white; views turnaround, front, side, back, expressions.
  - Tests: old brand loads, save and validation, deleted sheets unlink, prompt and AI sheet kind.
  - Default cast is now Toro, Chikurai, Bull and Cock. Toro's look is left blank for the owner; Chikurai is a pure black silhouette, as in the TORO story.
- **Phase 2a (21 Dec):** the free workflow, Manual runner.
  - Tables, created if missing (nothing existing changed): content_video_plans; content_video_runs, with the paid and Auto columns ready for later; content_free_ledger, one 'run' entry per run enforced by a unique index. content_assets gains duration_s.
  - Content → Video tab: plan a cartoon short, daily story or ad from an idea, characters, product and length. Claude writes the storyboard; without Claude, or when it fails, the idea is split into even clips to edit. Each shot's prompt is built in code from the shot, every character's look and never-changes, and the video rules.
  - Model choice: Veo 3.1 Lite (10 credits) unless someone speaks, then Omni Flash 720p (3 a second). 360p Omni drafts (1 a second) on any shot. Costs live in FLOW_MODEL_INFO in shared/video.ts.
  - Free credits: a 24-hour window from the first spend (Flow's rolling refresh), with the refresh time; note extra tries; match what Flow shows. Peak-hours warning (7:30 to 10:30 PM India).
  - Plans flag shots that don't fit today's credits, with the options: later, shorter, or 360p.
  - Run sheet per shot: numbered steps, model, quality, seconds, pictures to attach in order (each downloadable under its sheet file name), the expected clip name and the full prompt.
  - Upload: MP4, MOV or WebM streamed to disk (never held in memory), checked by its first bytes; size and length read from the MP4 header, so no ffmpeg. Replacing a clip never counts credits twice. Library has a Videos section for hand-made vlogs, recipes and travel.
  - Dropped shots: their clips are deleted after 14 days. Videos are not in the database backups (they are files; neither are pictures).
  - Not built on purpose: a zip of reference pictures (one download per picture instead), anything paid.
- **Phase 2b (21 Dec):** Auto, semi-automatic.
  - Shots or whole plans go to a queue (Send to Auto / Take back). One shot is made at a time; claiming refuses during Flow peak hours and when free credits are short, and never spends anything itself.
  - Runner page (Content → /content?tab=auto): the shot's numbered steps, the pictures by fixed name, the prompt, Next shot, and It failed buttons with reasons. Claude in Chrome follows it with the instruction copied from the Video tab's Auto setup.
  - Timeouts worked out when the queue is read: 6 h waiting goes back to by-hand; 30 min being made with no clip counts as a failed try. 3 failed tries go back to by-hand; peak pauses, no credits and sign-outs don't count as tries. New column content_video_runs.attempts (added if missing).
  - PC helper (npm run flow-helper, scripts/flow-helper.mjs, no extra installs): saves character sheets and pack pictures into C:\KochinJerky\Flow\refs under fixed names (toro-1.png), watches Downloads, uploads each finished clip to the shot being made, files it in Flow\clips. Config in C:\KochinJerky\Flow\helper.json (CRM address and runner key; private, on the PC only).
  - Runner key: made in the Video tab, shown once, only its hash stored, opens only /api/runner (ping, pictures, clip). Turn off or replace any time.
  - Tested end to end locally: the helper fetched the sheet, picked up a download and the shot became Made. Not yet tried with the real Claude extension and Flow.

## Next

- Before going live with 2a: measure Hostinger's real upload limit with a large clip (the app allows 300 MB, MAX_VIDEO_MB overrides).
- First real Auto run with the owner: can the extension attach pictures in Flow (from Flow's own uploads or the refs folder)? Adjust the steps from what happens.
- Ideas list: owner's own ideas plus Claude's, feeding video and picture plans. Pictures on the same engine as video.
- Phase 3: paid (Gemini Omni, fal). Phase 4: brand check for video, Reels and video stories with an approve step.
