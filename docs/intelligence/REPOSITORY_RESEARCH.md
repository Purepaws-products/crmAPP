# Repository research

29 Dec 2026. Method: history-less, checkout-less clones (nothing installed or run), file lists, licence files, keyword lines from READMEs, and targeted lines of the source files named below.

**Depth of verification.** "Read" = definitions or comments in that file were inspected. "Located" = the file exists but its logic was not reviewed. This was not a line-by-line code review, and official documentation sites were not read. Re-read the relevant code before building anything modelled on it. All twenty show pushes in December 2026 and none is archived.

## Commerce

| Repo | Valuable capability and how it is built | Evidence | Stack / needs | Fit |
|---|---|---|---|---|
| saleor/saleor (BSD-3) | Checkout as a stored object with `last_change` and email, expired by a scheduled task; webhooks; discount engine | Read `checkout/models.py`, `checkout/tasks.py` | Python/Django, GraphQL, its own database | Idea only: WooCommerce already is the storefront |
| vendurehq/vendure (GPLv3 or commercial) | Refund, cancellation and fulfilment lines as separate records; promotion conditions and actions | Located `entity/order-line-reference/*`, `config/promotion/*` | TypeScript/NestJS | Idea only (refund-line model). Do not copy code |

Both are complete commerce backends. Adopting either duplicates WooCommerce and this app's order pipeline.

## Market intelligence and search

| Repo | Capability | Evidence | Needs | Fit |
|---|---|---|---|---|
| apify/crawlee (Apache-2.0) | Crawling with request de-duplication and autoscaling | Read `request-dedup-cache.ts`; located `cheerio-crawler` | Node 22.15+ library | Oversized for watching tens of pages |
| dgtlmoon/changedetection.io (Apache-2.0) | Price and stock watching: reads product metadata from the page, normalises availability, removes duplicate prices | Read `processors/restock_diff/processor.py` | Python; headless browser for script-rendered pages | Best pattern for competitor watch |
| opensearch-project/OpenSearch (Apache-2.0) | Distributed search and analytics | README only | Java cluster, several GB of RAM (estimate) | No |
| typesense/typesense (GPL-3.0) | Typo-tolerant search, synonyms, curation, search analytics | Located `src/synonym_index.cpp`, `curation.cpp`, `analytics_manager.cpp` | C++ server, index in memory | Not at this catalogue size |
| meilisearch/meilisearch (MIT, parts BUSL-1.1) | Typo-tolerant and hybrid search, facets | Located `meilisearch/src/search/*` | Rust server | Not at this catalogue size |

## Analytics and experimentation

| Repo | Capability | Evidence | Needs | Fit |
|---|---|---|---|---|
| PostHog/posthog (MIT; `ee/` proprietary) | Web analytics, funnels, session attribution. Its "abandoned checkouts" is an importer of Shopify data, not its own feature | Read `shopify/queries/abandoned_checkouts.py`; located `products/web_analytics/*` | Large multi-service deployment | Cloud free tier is an option for storefront events; self-host no |
| growthbook/growthbook (MIT; `enterprise/` dirs proprietary) | Experiment statistics and power calculation | Read `shared/src/power/power.ts` | Node + MongoDB | Borrow the sample-size idea |
| Flagsmith/flagsmith (BSD-3) | Flags and segments with rules | Read `segments/models.py` | Django + Postgres | No: the app's switches are enough |

## Data engineering

| Repo | Capability | Evidence | Needs | Fit |
|---|---|---|---|---|
| ClickHouse/ClickHouse (Apache-2.0) | Funnel, retention and sequence aggregate functions | Read `AggregateFunctionWindowFunnel.cpp`; located retention | Separate database server | No. SQLite window functions cover this volume |
| dagster-io/dagster (Apache-2.0) | Scheduled assets, freshness checks with deadlines | Read `freshness_checks/last_update.py` | Python services | Borrow freshness checks |
| dbt-labs/dbt (was dbt-core; Apache-2.0) | Data tests and source freshness. `main` is now a Rust rewrite | Located `crates/dbt-freshness/src/freshness.rs` | Warehouse | Borrow "data tests" |
| airbytehq/airbyte (ELv2) | WooCommerce connector with `modified_after` incremental sync | Read `source-woocommerce/manifest.yaml`, `metadata.yaml` (certified, GA) | Heavy platform | No: the app already syncs Woo, Zoho, Meta, Google |

## AI infrastructure

| Repo | Capability | Evidence | Fit |
|---|---|---|---|
| langchain-ai/langgraph (MIT) | Pause for human input and resume, retry policy | Read `types.py` (`interrupt`, `RetryPolicy`) | Pattern only; Python |
| deepset-ai/haystack (Apache-2.0) | Retrieval pipelines and answer evaluators | Located `components/evaluators/*` | Borrow evaluation of bot answers |
| Significant-Gravitas/AutoGPT (`autogpt_platform` is Polyform Shield) | Human approve/reject step inside a workflow | Read `blocks/human_in_the_loop.py` | No autonomous agent; keep approvals |

## Marketing and engagement

| Repo | Capability | Evidence | Needs | Fit |
|---|---|---|---|---|
| mautic/mautic (GPLv3) | Segments, points, campaign branches on inaction | Read `InactiveExecutioner.php` | PHP + MySQL, cron | Borrow "did not do X" branching |
| knadh/listmonk (AGPL-3.0) | Bounce and complaint handling from mailboxes and provider webhooks | Read `internal/bounce/bounce.go`, `cmd/bounce.go` | Go + Postgres | Borrow bounce suppression |
| chatwoot/chatwoot (MIT; `enterprise/` proprietary) | Automation rules (event, conditions, actions), assignment with rate limit, canned replies | Read `automation_rule.rb`, `rate_limiter.rb` | Rails, Sidekiq, Postgres, Redis | Borrow canned replies and assignment |

No additional repository is recommended: the gaps are mostly data-quality and access-control work inside the app.
