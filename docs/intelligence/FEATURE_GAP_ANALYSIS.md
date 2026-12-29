# Feature gap analysis

Classes: **A** missing · **B** improve existing · **C** external service · **D** build natively · **E** not worth adding.
Size: S (one module), M (several modules and a screen), L (new data flow end to end).
"Infra: none" means it runs in the current process and database. No third-party code is copied for any item, so source licences place no restriction on it (see LICENSING_AND_SECURITY_REVIEW.md). Value is a judgement from how the business works, not a measured figure.

## P0: protect what exists

### 1. Users and roles — A, D · M · infra: none · value: very high
- **Source idea:** role permissions as in Saleor's `permission/` and Chatwoot roles.
- **How they do it:** named users with permission sets checked on each request.
- **Now:** one shared password; staff who use `/stock` can open accounts, customers and delete leads.
- **Build:** `users` table (name, password hash, role: owner, staff-stock, staff-orders), role check per router in `app.ts`, real actor in `acc_audit` and `order_events`. Keep the current password working as the owner until users exist.
- **Data:** existing audit and stock-entry names. **Security:** closes the largest exposure.

### 2. Off-site backups — B, D (storage external) · S · value: very high
- **Now:** `backup.ts` snapshots sit beside the database on the same disk; uploads (bills, statements, receipts, slips) are in no backup.
- **Build:** daily encrypted copy of snapshot and uploads to object storage or Drive; a restore test. **Privacy:** encrypt before upload; the key stays off the host.

## P1: make the numbers right

### 3. True profit and contribution margin — B, D · M · infra: none · value: very high
- **Source idea:** Vendure's refund and cancellation lines.
- **Now:** `profit.ts` costs products at today's average `items.unit_cost`, although `stock_movements` already records the lot cost at dispatch. Courier cost is assumed to equal the shipping charged (or a setting). RTO orders still count as revenue. Refunded orders drop out, so their losses vanish. Partial refunds are not read.
- **Build:** cost from dispatch movements; `orders.courier_cost` (entered, or imported from the courier bill); refund amount from WooCommerce; RTO and refund losses as their own lines; gross profit and contribution margin shown separately; one shared definition of "sold".
- **Modules:** `profit.ts`, `order-sync.ts`, `orders.ts`, business cards. **Complexity driver:** getting real courier charges.

### 4. Customer value, acquisition cost, cohorts — A, D · M · infra: none · value: very high
- **Source idea:** PostHog retention, ClickHouse `retention`.
- **How:** group people by first-purchase period and follow later activity.
- **Now:** repeat rate and segments exist (`buyer-insights.ts`); no lifetime value, acquisition cost, payback or cohorts.
- **Build:** one customer key (normalised phone, else email) across `orders`, `leads`, `wa_contacts`; monthly cohorts; lifetime **contribution margin** per customer; new-customer acquisition cost = ad spend ÷ first-time buyers attributed to it (`attr_channel`), with the unattributed share shown.
- **Privacy:** computed locally. **Depends on:** item 3.

### 5. Data health and job monitoring — B, D · S–M · infra: none · value: high
- **Source idea:** Dagster freshness checks, dbt data tests.
- **Now:** errors are logged; a job that silently stops is not noticed (tracking data stopped on 20 Aug 2026 when the store plugin stopped).
- **Build:** `job_runs` table, "no successful run since" alerts, nightly tests (unmatched SKUs, zero-cost items sold, shipped with no AWB, attribution share unknown), shown on Home and in the morning summary.

## P2: earn more from the same customers

### 6. Failed-payment and abandoned-checkout recovery — A, D · M–L · value: high
- **Source idea:** Saleor checkout with `last_change`.
- **Now:** pending orders get a WhatsApp reminder; `failed` store orders are filed as cancelled and not followed up; unfinished website checkouts are invisible.
- **Build, step 1 (S):** follow up failed orders through the existing reminder path. **Step 2 (M–L):** a small WordPress hook or existing plugin posting checkout and cart events to `/hooks/shop/<token>`; new `checkout_events` table with short retention.
- **Privacy:** store only with consent wording at checkout; marketing messages need opt-in.

### 7. Website funnel — A, C or D · M · value: high
- **Now:** only the source of completed orders (`attribution.ts`).
- **Option:** PostHog Cloud or Google Analytics for views → cart → checkout, pulling daily totals into the app. **External.** No personal data sent. Choose this over building event analytics here.

### 8. Segments that drive action, with a holdout — B, D · M · infra: none · value: high
- **Source idea:** Mautic segments and inaction branches; GrowthBook statistics.
- **Now:** segments are reports. Workflows target only customers/leads/everyone; WhatsApp offers target opted-in or quiet-for-N-days.
- **Build:** reuse the segment definitions as audiences for workflows, WhatsApp, Meta and Google lists; leave a random share unmessaged and compare. State when the sample is too small to conclude.
- **Security:** consent and opt-outs stay enforced at send time.

### 9. Deliverability and consent — B, D · S · infra: none · value: medium-high
- **Source idea:** listmonk bounces.
- **Now:** unsubscribe links work; Resend bounces and complaints are not received (Gmail outreach bounces are).
- **Build:** signed Resend webhook, suppression list, per-person export and delete. Needed ahead of the DPDP duties due May 2027.

## P3: useful, later

### 10. Competitor price and stock watch — A, D · M · value: medium
- **Source idea:** changedetection restock processor.
- **Build:** owner lists competitor product pages; a daily fetch reads JSON-LD price and availability; `competitor_products`, `competitor_observations`; alert on change; price per 100 g against `items.sale_price` / `pack_grams`. Plain `fetch`, respect robots and terms, no login or evasion. Pages that need a browser are reported as unreadable.

### 11. Inbox: saved replies, assignment — B, D · S · value: medium (after item 1)
From Chatwoot. Neither saved replies nor assignment exists.

### 12. Global search — B, D · S · value: medium
`listLeads` uses `LIKE`. SQLite FTS5 across orders, leads and messages (FTS5 confirmed on the local Node 24.18; confirm on the host).

### 13. Bot answer checks — B, D · S · value: medium
From Haystack evaluators: replay `bot_unanswered` and real questions against expected answers before changing prompts. Strip names and numbers first.

## E: not worth adding

| Feature | Reason |
|---|---|
| Saleor or Vendure as commerce engine | Duplicates WooCommerce and the order pipeline |
| OpenSearch, Typesense, Meilisearch | A handful of products; FTS5 covers internal search |
| ClickHouse, Dagster, dbt, Airbyte | A warehouse stack for data that fits one SQLite file |
| Mautic, listmonk, Chatwoot services | Second copy of contacts, consent and inbox; PHP/Go/Rails to run |
| Flagsmith, self-hosted PostHog or GrowthBook | Existing switches suffice; heavy services |
| LangGraph, AutoGPT, autonomous agents | Claude calls with approval steps already do the job |
| Website A/B testing | Likely too little traffic; revisit once item 7 gives real numbers |
| A new promotions engine | WooCommerce coupons are already synced |
