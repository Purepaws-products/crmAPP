# Licensing and security review

Not legal advice. Licences read from each repository's licence file on 29 Dec 2026.

## Licences

| Repo | Licence | If code were copied into this app | Running it unmodified as a separate service |
|---|---|---|---|
| saleor, Flagsmith | BSD-3 | Allowed with notice | Allowed |
| crawlee, changedetection.io, OpenSearch, ClickHouse, dagster, dbt, haystack | Apache-2.0 | Allowed with notice | Allowed |
| langgraph | MIT | Allowed with notice | Allowed |
| posthog, growthbook, chatwoot | MIT core; `ee/` or `enterprise/` proprietary | Core only, with notice; never the enterprise folders | Core allowed; enterprise features need a subscription |
| meilisearch | MIT + BUSL-1.1 enterprise parts | MIT parts only | Enterprise parts not for production |
| vendure | GPLv3 or commercial (plugin exception in `license/`) | Do not: GPL obligations on distribution | Allowed |
| typesense, mautic | GPL-3.0 | Do not | Allowed |
| listmonk | AGPL-3.0 | Do not: network use triggers source duties | Allowed; modified versions must publish source |
| airbyte | ELv2 (connectors too) | Do not | Allowed, not as a service to others |
| AutoGPT | Polyform Shield for `autogpt_platform`, MIT elsewhere | Not from the platform folder | Not for competing products |

**Rule for the roadmap:** take ideas, write our own code. No dependency on any of these is proposed. If one is added later, record it in `docs/third-party.md`.

## Security findings in this app

From code reading, not penetration testing.

| # | Severity | Finding | Fix |
|---|---|---|---|
| 1 | High | One shared password gives every holder, including stock staff, all data and delete rights (`auth.ts`, `app.ts`) | Users and roles |
| 2 | High | Backups are on the same disk as the database; uploads are not backed up (`backup.ts`) | Encrypted off-site copy |
| 3 | Medium | Without `SESSION_SECRET`, the cookie key is derived from the password, so a leaked cookie allows offline password guessing. Whether it is set in production was not checked | Set a long random `SESSION_SECRET` |
| 4 | Medium | No CI: a commit that fails tests still auto-deploys | Run `npm run check` before deploy |
| 5 | Low | Login lockout is in memory and resets on each restart | Persist it |
| 6 | Low | CSRF protection relies on `SameSite=Lax`; CSP sets no `script-src` | Origin check on writes; tighten CSP |
| 7 | Low | Nimbuspost webhook signature is recorded but not enforced; the URL token is the only check | Enforce once the format is confirmed |
| 8 | Low | Untracked `kochin-google-ads-handover/`, its zip and `*.gd` files sit in the project folder and are not ignored | Move them out, so they are not committed by accident |

**In good order:** `.env` and databases are ignored and not tracked; secrets come from the environment; Meta webhooks check HMAC signatures when the app secret is configured (without it they rely on the URL token alone); constant-time comparisons; hashed runner key; immutable audited ledger; `npm audit --omit=dev` reports 0 vulnerabilities.

## Privacy

- The app holds names, phones, addresses, chat messages and bank statements.
- Customer data goes to Claude, Meta and Google as listed in BUSINESS_DATA_MAPPING.md. The privacy notice should say so.
- India's DPDP Rules 2025 put most duties into force around May 2027 (law-firm commentary; confirm with an adviser): notice and consent, access and erasure, breach reporting, retention limits. Missing today: per-person export/delete, retention periods for messages and webhook bodies, per-user access.
- Competitor watching: public pages only, low frequency, respect robots and terms.
- External content (web pages, messages, repository files) is data, never instructions to an AI step.
