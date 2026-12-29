# Business data mapping

From the schema in `server/db.ts` and module schemas. Production row counts are unknown.

## Entities

| Entity | Exists as | Gap |
|---|---|---|
| Products / variants | `items` (stage `finished`), `bundle_components`; flavour and pack are separate SKUs | No variant grouping; website-only products may be unmatched |
| Categories | `items.category`, `items.stage` | — |
| Orders, items | `orders`, `order_items`, `order_events` | `store_orders` is an older parallel copy for lead history |
| Customers | `leads`, `wa_contacts`, `social_users`, `b2b_shops` | No single customer key |
| Customer events | `activities`, `order_events`, `wa_inbound`, `notifications`, `email_sends` | No website events |
| Sessions | none (`bot_sessions` is chat state) | External analytics |
| Payments | `orders.payment_status/method/ref`, `chat_pay_links`, `acc_payments` | No refund amount or gateway fee per order |
| Inventory, suppliers | `stock_lots`, `stock_movements`, `stock_entries`, `suppliers`, `purchases` | — |
| Campaigns, ad results | `ad_objects`, `ad_daily`, `ad_audience`, `google_insights`, `ad_tests`, `google_tests` | — |
| Product cost | `items.unit_cost` (average), `stock_movements.unit_cost` (actual) | Profit uses the average |
| Discounts | `store_coupons`, `ad_coupons`, `orders.coupon_codes` | Discount amount not stored |
| Returns | `orders.exception = 'rto'`, movement reason `return` | No return or refund record |
| Shipping cost | `orders.shipping_total` (charged to customer) | Actual courier cost not stored |
| Competitor observations | none | New tables if item 10 is approved |

## Additions proposed (only where nothing equivalent exists)

| Item | Change | Why existing tables do not serve |
|---|---|---|
| 1 | `users`; `user_id` on `acc_audit`, `order_events`, `stock_entries` | No user table |
| 3 | `orders.courier_cost`, `orders.refund_amount`, `orders.discount_total` | Not captured anywhere |
| 4 | `orders.customer_key` (derived, indexed) | Phone/email matching is repeated per module |
| 5 | `job_runs` | `error_log` records failures, not successes |
| 6 | `checkout_events` | No pre-order data |
| 9 | `email_suppressions` (or extend `outreach_optouts`) | `leads.email_opt_out_at` misses non-leads |
| 10 | `competitor_products`, `competitor_observations` | None |

All additive, through the existing add-if-missing migration and its startup snapshot.

## Metric definitions

"Sold" = `stage != 'cancelled'` and payment `paid`, `credit` or delivered `cod`. Dates in India time. One function, used everywhere.

| Metric | Definition | Source |
|---|---|---|
| Revenue | Sold order totals less refunds | `orders` |
| Gross profit | Revenue − product cost at dispatch | plus `stock_movements` |
| Contribution margin | Gross profit − packing − courier − payment fee − RTO/refund loss − attributed ads | plus settings, `courier_cost`, `ad_daily` |
| New-customer acquisition cost | Ad spend ÷ first-time customers attributed to ads; show unattributed share | `ad_daily`, `orders.attr_channel` |
| Repeat purchase rate | Customers with 2+ sold orders ÷ customers, within a stated window | `orders` |
| Customer lifetime value | Cumulative contribution margin per customer by cohort month; observed, not predicted | cohorts |

Any estimated input (cost, courier) stays labelled as estimated, as `profit.ts` does today.

## Data leaving the system

| To | Sent today | Proposed change |
|---|---|---|
| Claude | Chat text and that customer's recent orders; slip photos (receiver name, phone, pincode); aggregated totals for buyer analysis | None new |
| Meta, Google | Customer lists for audiences | Segment lists reuse the same path, consented people only |
| External web analytics (item 7) | — | Anonymous page and cart events only |
| Researched repositories | Nothing | Nothing |
