# Implementation roadmap

**Status (29 December 2026): approved and built on branch `intelligence`, items 3 to 10. Users and roles (1) and off-site backups (2) are deferred by the owner. Not merged or deployed.**

## Executive summary

**Already done exceptionally well:** one system from raw meat to the books: lot-level inventory and traceability, dispatch with slip reading, an in-house ledger, Meta and Google ad control with written diagnosis, three chat channels with consent, and per-order profit. 368 passing tests.

**Important gaps:** user roles, off-site backup, accurate cost and loss figures, customer lifetime value and acquisition cost, sight of the website before an order, and notice when a data feed stops.

**Ten highest-value improvements**
1. Users and roles
2. Off-site encrypted backups
3. True profit and contribution margin
4. Data health and job alerts
5. Customer key, cohorts, lifetime value, acquisition cost
6. Failed-payment, then abandoned-checkout recovery
7. Website funnel
8. Segments that drive messages and audiences, with holdouts
9. Bounce, consent, export and delete
10. Competitor price and stock watch

**Repositories worth integrating:** none as a self-hosted service. At most, PostHog Cloud for website events. The rest are design references: changedetection.io (price watch), listmonk (bounces), Dagster and dbt (checks), Mautic and Chatwoot (segments, inbox), Vendure (refund records).

**Build natively:** everything else.

## Sequence

One branch per item from `main`, each with tests, `npm run check`, a snapshot-safe migration, documentation and your approval before merging (merging deploys).

| Phase | Items | Size | Done when |
|---|---|---|---|
| 1 Safety | 2 Backups, 1 Roles, `SESSION_SECRET`, pre-deploy check | S, M | A backup restores on another machine; a stock login cannot open Accounts |
| 2 Trust the numbers | 3 Profit, 4 Health checks | M, S–M | A sampled set of real orders reconciles with courier bill and dispatch cost; a stopped feed alerts |
| 3 Know the customer | 5 Value and cohorts | M | Totals agree with the profit report |
| 4 Grow | 6 step 1, 9, 8, 7, 6 step 2 | S, S, M, M, M–L | Recovered orders and holdout difference are visible |
| 5 Later | 10 Competitors, saved replies, search, bot checks | M, S, S, S | — |

## Costs

| Item | Extra cost | Note |
|---|---|---|
| Native work | None expected | Runs on current hosting; watch response times after items 5 and 7 |
| Off-site backup | Small storage fee or a free tier | Not priced |
| PostHog Cloud (optional) | Free tier advertised in its README | Check limits at sign-up |
| Claude, WhatsApp, ads | As today; segment messaging raises WhatsApp message fees | Usage not measured |
| If any heavy service were self-hosted | A VPS: Hostinger India lists roughly ₹779/month introductory for 2 vCPU / 8 GB, about ₹1,199 on renewal, before tax; sources disagree ([Hostinger](https://www.hostinger.com/in/vps-hosting), [review](https://zoutons.com/news/hostinger-vps-price-india-2026)) | Not proposed |

Maintenance for the native plan: no new services to patch; an occasional restore test and a look at health alerts.

## Decisions needed from you

1. Which phases to approve (recommended: 1 and 2 now).
2. Who needs logins, and what each may see.
3. Where off-site backups should go.
4. Whether courier charges are available as a monthly bill or sheet.
5. Whether a small WordPress addition on the store is acceptable for checkout events.

## Limits of this review

Production data and server settings were not inspected, so volumes, traffic and the value of each item are unmeasured. Repository code was checked selectively (see REPOSITORY_RESEARCH.md). Nothing was verified in a browser.
