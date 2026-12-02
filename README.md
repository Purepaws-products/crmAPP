# CRM

A lightweight, self-hosted CRM for tracking leads, moving them through a sales pipeline, and seeing how the business is performing.

- **Leads**: searchable, filterable, sortable list of every contact, with CSV export, create/edit/delete, and a detail panel showing the full activity history (calls, emails, meetings, notes, stage changes).
- **Pipeline**: Kanban board with one column per stage (New → Contacted → Qualified → Proposal → Negotiation → Won / Lost). Drag a card to move a lead; every move is logged. Column totals and weighted pipeline value are shown.
- **Analytics**: KPIs (total leads, open & weighted pipeline, revenue won, win rate, average deal size, time to close), new leads and revenue per month, open pipeline by stage, lead-source performance, team leaderboard and a live activity feed.

On first start the app loads **140 realistic mock leads** spread over the past year so every screen has data. Run `npm run seed` at any time to reset to fresh mock data.

## Tech stack

| Layer    | Choice |
|----------|--------|
| Frontend | React 19, TypeScript, Vite, React Router, TanStack Query, Recharts |
| Backend  | Node.js + Express 5 REST API, Zod validation |
| Database | SQLite via Node's built-in `node:sqlite` (no native build step) |
| Tests    | `node:test` API tests against an in-memory database |

The server runs TypeScript directly using Node's built-in type stripping, so there is no separate server build.

## Requirements

- Node.js **22.18+** (24 LTS recommended)

## Getting started

```bash
npm install
npm run dev
```

Open http://localhost:5173. The API runs on http://localhost:3001, and Vite proxies `/api` to it.

## Scripts

| Command             | What it does |
|---------------------|--------------|
| `npm run dev`       | API (auto-restart on change) + Vite dev server with hot reload |
| `npm run build`     | Type-check everything and build the web client into `dist/` |
| `npm start`         | Production server: serves the API **and** the built client on `PORT` (default 3001) |
| `npm run seed`      | Wipe the database and load fresh mock data |
| `npm test`          | Run the API test suite |
| `npm run typecheck` | Type-check client and server |

## Configuration

Copy `.env.example` to `.env` (or set real environment variables):

| Variable        | Default          | Purpose |
|-----------------|------------------|---------|
| `PORT`          | `3001`           | Port the server listens on |
| `DATABASE_PATH` | `./data/crm.db`  | SQLite database file |
| `SEED_ON_EMPTY` | `true`           | Load mock data when the database is empty. Set to `false` for a clean production start. |
| `APP_PASSWORD`  | (none)           | Team password. When set, everyone must sign in. **Set this before the app is reachable on the internet.** |
| `SESSION_SECRET`| derived          | Random string used to sign session cookies. Changing it signs everyone out. |
| `CURRENCY`      | store, else `USD`| Currency code for showing money. Defaults to the online store's currency once synced. |
| `WOO_URL`       | (none)           | WooCommerce store URL, e.g. `https://example.com`. |
| `WOO_CONSUMER_KEY` / `WOO_CONSUMER_SECRET` | (none) | WooCommerce REST API key with **Read** access. |
| `WOO_DEFAULT_OWNER` | `Unassigned` | Owner given to newly imported store customers. |
| `WOO_SYNC_MINUTES`  | `60`         | How often the store is synced automatically. |

### Online store (WooCommerce) sync

With the `WOO_*` variables set, the CRM imports store customers (registered and guest checkouts) as leads with source **Online store**, matched by email. Each order appears on the customer's timeline; paid orders (processing/completed) set the lead's value to lifetime spend and move it to **Won**. Syncs run hourly and from the **Sync now** button on the Leads page. They never create duplicates and never overwrite owner, stage or notes edited in the CRM. Customer import is refused until `APP_PASSWORD` is set.

## Deploying

The app is a single Node process: `npm ci && npm run build && npm start`.
Any host that runs Node and offers a **persistent disk** for the SQLite file works (Render, Railway, Fly.io, a VPS). Point `DATABASE_PATH` at the persistent volume and set `SEED_ON_EMPTY=false` before going live with real data.

Set `APP_PASSWORD` before exposing it on the internet; without it anyone with the URL can read and change data.

## API

All endpoints are under `/api`.

| Method | Path                         | Description |
|--------|------------------------------|-------------|
| GET    | `/health`                    | Health check |
| GET    | `/meta`                      | Stages, sources and owners |
| GET    | `/leads`                     | List leads. Query: `search`, `stage`, `source`, `owner`, `sort`, `order` |
| POST   | `/leads`                     | Create a lead |
| GET    | `/leads/:id`                 | Lead with activity history |
| PATCH  | `/leads/:id`                 | Update fields (stage changes are logged automatically) |
| DELETE | `/leads/:id`                 | Delete a lead and its activities |
| POST   | `/leads/:id/activities`      | Log a `note`, `call`, `email` or `meeting` |
| GET    | `/analytics`                 | Aggregated dashboard data |

## Project structure

```
server/        Express API, SQLite access, analytics, mock-data seeder, tests
shared/        Domain types and constants shared by server and client
src/           React app
  pages/       Leads, Pipeline, Analytics
  components/  Lead drawer, forms, modal, badges, toasts
```
