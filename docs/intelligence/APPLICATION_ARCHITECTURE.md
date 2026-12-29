# Application architecture

Audit date: 29 Dec 2026. Code at `f427fe4` (same as `origin/main`). Type check passes; 368 of 368 tests pass.
Read from source. The production database and server were not accessed, and the local database holds only mock leads and no orders.

## Shape

One Node 22.18+ process on Hostinger: Express 5 API, built React client and all scheduled jobs. TypeScript runs through Node type stripping. SQLite (`node:sqlite`, synchronous) is the only store. About 66,000 lines in `server/`, `shared/`, `src/`.

```
React 19 + TanStack Query + Recharts  (src/, 15 nav sections, /stock staff app)
        │ /api (cookie session)                public: /hooks/*, /t/:code, /m/:file, /unsubscribe
Express routers (server/app.ts) ── Zod validation ── error log
        │
SQLite crm.db (WooCommerce and Zoho feed it)     uploads/ and backups/ beside it
        │
Outbound: WooCommerce, Zoho Books, WhatsApp Cloud, Instagram/Messenger, Meta Ads, Google Ads,
          Resend, Gmail, Google Places, OpenStreetMap, Shiprocket, Nimbuspost, Claude, Gemini, OpenAI
```

`README.md` describes an early version (leads and pipeline). `PROGRESS.md` covers Accounts and Content video.

## Modules

| Domain | Main files | Main tables |
|---|---|---|
| Leads, pipeline, CRM analytics | `repository.ts`, `analytics.ts` | leads, activities |
| Orders and dispatch | `orders.ts`, `order-sync.ts`, `order-routes.ts`, `awb-vision.ts`, `tracking.ts`, `packing.ts` | orders, order_items, order_events, woo_outbox, logistics_webhooks |
| Inventory, purchases, production | `inventory.ts`, `production.ts`, `erp-routes.ts` | items, bundle_components, stock_lots, stock_movements, stock_entries, suppliers, purchases, recipes, production_batches |
| Accounts | `acc-*.ts` | acc_* (immutable ledger, hash-chained audit) |
| Ads | `meta-ads.ts`, `google-*.ts`, `ad-tests.ts`, `ad-analytics.ts`, `attribution.ts`, `audience.ts` | ad_objects, ad_daily, ad_audience, google_insights, ad_tests, google_tests, ad_coupons |
| Messaging | `whatsapp.ts`, `wa-shop.ts`, `wa-assistant.ts`, `chatbot.ts`, `social-chat.ts` | wa_*, social_*, notifications, bot_sessions |
| Email | `workflows.ts`, `order-email.ts`, `outreach.ts` | workflows, workflow_enrollments, email_sends, outreach_* |
| Content | `content*.ts` | content_* |
| Business reports | `profit.ts`, `buyer-insights.ts`, `material-forecast.ts`, `owner-summary.ts`, `b2b.ts` | b2b_shops, b2b_reminders |
| Prospecting | `prospects.ts`, `outreach.ts` | prospects, prospect_searches |
| Operations | `backup.ts`, `error-log.ts`, `auth.ts` | settings, error_log |

## Cross-cutting

- **Auth:** one shared password, 30-day signed cookie, 10 failed logins per IP per 15 minutes. No users or roles. A separate hashed key protects `/api/runner`.
- **Jobs:** in-process timers (`server/index.ts`): store, orders, Zoho, WhatsApp, chat bots, workflows, order emails, shipping, ad syncs, reports, outreach, content, daily backup. No persisted run history. The host idles the app, so an external cron pings `/api/health`.
- **Migrations:** `CREATE TABLE IF NOT EXISTS` plus add-column-if-missing at start, after a snapshot. No versioned migrations.
- **AI:** Claude for replies, content, ad and buyer analysis, slip reading; code fallbacks and human approval in several flows. Image generation through Gemini/OpenAI.
- **Deploy and tests:** GitHub auto-deploy; `node:test` against in-memory SQLite. No CI workflow in the repo (`.github/` is absent), so nothing blocks a failing commit from deploying. No browser tests.
- **Payments:** taken by WooCommerce, or Razorpay through WhatsApp Payments. The app records status and reference only.

## Capability map

**Strong:** orders and dispatch; lot-level inventory with traceability; in-house accounts and GST prep; Meta and Google ad management with written diagnosis; WhatsApp/Instagram/Facebook messaging with consent and opt-outs; per-order profit; buyer segments and reorder habit; content planning and posting; error log.

**Partial:** profit accuracy, customer identity, segmentation-to-action, returns and refunds, email deliverability, search, monitoring of jobs, backups.

**Absent:** user roles, website behaviour and checkout funnel, customer lifetime value / acquisition cost / cohorts, competitor observation, off-site backup.

## Technical debt and limits

1. `shared password = full access`, including staff who use `/stock`.
2. "Sold" is defined differently: `profit.ts` counts `paid, credit`; `buyer-insights.ts` also counts `cod`. CRM analytics groups months in UTC, profit in India time.
3. Two customer records: `leads` (keyed by email) and order `phone`/`email`. `store_orders` and `orders` both hold website orders.
4. Large files (`db.ts` 1,061 lines, `whatsapp.ts` 1,159, several pages above 700).
5. Synchronous SQLite in one process: a heavy report delays webhooks and chat replies. Fine at present volume; measure before adding analytics over events.
6. One process and one disk: no redundancy.
