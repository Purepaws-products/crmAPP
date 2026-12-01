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

## Deploying

The app is a single Node process: `npm ci && npm run build && npm start`.
Any host that runs Node and offers a **persistent disk** for the SQLite file works (Render, Railway, Fly.io, a VPS). Point `DATABASE_PATH` at the persistent volume and set `SEED_ON_EMPTY=false` before going live with real data.

Before exposing it on the public internet, add authentication. The API currently has no login, so anyone with the URL could read or change data.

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
