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
| `WOO_CONSUMER_KEY` / `WOO_CONSUMER_SECRET` | (none) | WooCommerce REST API key. **Read** is enough for importing; **Read/Write** lets Orders update the store's status. |
| `WOO_DEFAULT_OWNER` | `Unassigned` | Owner given to newly imported store customers. |
| `WOO_SYNC_MINUTES`  | `60`         | How often the store is synced automatically. |
| `RESEND_API_KEY`    | (none)       | Resend API key (sending access). Turns on workflow emails. |
| `EMAIL_FROM`        | (none)       | Sender on a domain verified in Resend, e.g. `Kochin Jerky Co. <hello@kochinjerkycompany.com>`. |
| `PUBLIC_URL`        | (none)       | This CRM's public address, used for unsubscribe links and for the post images Instagram and WhatsApp fetch. |
| `META_SOCIAL_TOKEN` | `META_ADS_TOKEN` | Meta token for posting to the Facebook page and Instagram (pages_show_list, pages_read_engagement, pages_manage_posts, instagram_basic, instagram_content_publish). |
| `WHATSAPP_APP_ID`   | (none)       | Meta app id, needed once to submit the `kj_post_image` template (its sample image is uploaded through the app). |
| `EMAIL_REPLY_TO`    | (none)       | Where customer replies go. |
| `SHOP_URL`          | `WOO_URL`    | Where the email buttons link. |
| `EMAIL_DAILY_LIMIT` | `90`         | Most workflow emails in any 24 hours (Resend's free plan allows 100 a day). |
| `EMAIL_SEND_HOURS` / `EMAIL_TIMEZONE` | `9-19` / `Asia/Kolkata` | Emails only go out in this window. |
| `WORKFLOW_RUN_MINUTES` | `15`      | How often workflows enrol people and send due emails. |
| `EMAIL_ADDRESS` / `EMAIL_BRAND` | Kochin Jerky | Postal address and name in the email footer. |
| `ZOHO_CLIENT_ID` / `ZOHO_CLIENT_SECRET` / `ZOHO_REFRESH_TOKEN` | (none) | Zoho Books Self Client credentials (scope `ZohoBooks.invoices.READ,ZohoBooks.contacts.READ`). Turns on the invoice import. |
| `ZOHO_ORG_ID` | default org | Zoho Books organisation ID, when the account has more than one. |
| `ZOHO_DC` | `in` | Zoho data centre: `in` for zoho.in accounts, `com`, `eu`, `com.au`, … |
| `ZOHO_INVOICE_STATUSES` | all but draft/void | Comma list of invoice statuses that enter the pipeline, e.g. `sent,overdue,paid`. |
| `ZOHO_SYNC_MINUTES` | `30` | How often Zoho Books is checked. |
| `WHATSAPP_TOKEN` / `WHATSAPP_PHONE_NUMBER_ID` / `WHATSAPP_BUSINESS_ACCOUNT_ID` | (none) | Meta WhatsApp Cloud API: a system user's permanent token, and the sending number's and account's IDs. Turns on WhatsApp. |
| `WHATSAPP_APP_ID` / `WHATSAPP_APP_SECRET` | (none) | The Meta app: lets the app register its own webhook and checks webhook signatures. |
| `WHATSAPP_PROVIDER` | `meta` | `360dialog` to send through 360dialog instead, with `WHATSAPP_API_KEY`. |
| `SHIPROCKET_EMAIL` / `SHIPROCKET_PASSWORD` | (none) | A Shiprocket API user (Settings → API in Shiprocket; a separate email from the main login). Turns on the Shiprocket sync. |
| `NIMBUSPOST_EMAIL` / `NIMBUSPOST_PASSWORD` | (none) | Nimbuspost API login. Turns on Nimbuspost tracking checks. |
| `SHIPPING_SYNC_MINUTES` | `15` | How often Shiprocket / Nimbuspost are checked. |
| `EMAIL_DAILY_CAP` | `100` | Most emails sent in 24 hours (shipping and workflow emails together; Resend's free plan allows 100 a day). |
| (none) | `919995950087` | Tracking pages link to the WhatsApp bot; the escalation number is in `shared/contact.ts`. |

### WhatsApp

The **WhatsApp** screen sends messages through Meta's WhatsApp Cloud API directly (no monthly fee; Meta charges per message). It sends from a second number kept only for the app, so the main business number stays on the WhatsApp Business phone app. 360dialog is still supported with `WHATSAPP_PROVIDER=360dialog`.

- **Inbox**: everything customers send to the app's number, with the messages the app sent them, their recent orders, photos, voice notes and documents. The team can reply for 24 hours after the customer's last message (WhatsApp's rule); after that only approved templates can be sent. Unread conversations show on the Inbox tab and the Home screen.

- **Automatic messages**, each with its own switch, off until turned on: order updates; payment reminders (once per order still waiting for payment, after a set number of hours, within 3 days); new lead follow-up (leads added in the app with a mobile number, after a set delay; dropped if the lead is won or lost first); reorder reminders (customers who agreed to offers, a set number of days after their last order).
- **Templates**: WhatsApp only allows business-started messages from Meta-approved templates. *Submit to Meta* sends the ones the app needs (`kj_*`) for approval; the page shows their status. A switch can only be turned on once its templates are approved.
- **Offers**: pick an approved marketing template, fill its variables, and send it to everyone who agreed to offers or to those who haven't ordered in a number of days.
- **Consent**: offers and reorder reminders only go to customers recorded as agreeing (on the WhatsApp page, or on a lead or order). Replying STOP stops all automatic messages; STOP PROMOTIONS stops offers only; START undoes it.
- **Tracking replies** (switch): when a customer asks about their order ("where is my order", "tracking", "parcel evide"…), the app answers with the status, courier, AWB and link of their orders from the last 60 days, at most once every 6 hours. Customers with no recent order are left for the team.
- **Sending**: every 30 seconds once `WHATSAPP_API_KEY` and `APP_PASSWORD` are set. Temporary errors are retried up to 5 times; messages older than 48 hours are dropped rather than sent late.
- **Webhook**: `/hooks/wa/<token>` (shown on the page; the token comes from `SESSION_SECRET`) receives delivery reports and replies. *Register webhook* on the Settings tab sets it up with Meta (needs the app ID and secret).
- **WhatsApp shop** (switch, off until set up): customers browse the products in WhatsApp's catalog, send a cart, fill in WhatsApp's address form, and pay by UPI inside the chat (WhatsApp Payments with the store's Razorpay account).
  - The cart is priced from Inventory, not from the message. Delivery is charged with the website's own shipping zones and cart-value rules, read from WooCommerce (read-only) twice a day.
  - Each cart becomes a New WhatsApp order (`WA-0001`…) waiting for payment, so it reserves stock. Paid in WhatsApp → the order is marked paid with the Razorpay reference, and the customer gets a receipt in the chat.
  - The app asks WhatsApp every few minutes about open payments, in case a webhook is missed. Not paid within 24 hours → the order is cancelled. A new cart replaces an unpaid one.
  - Customers who write "menu", "price list", "I want to order" and so on get the catalog, at most once every 6 hours. The inbox has a *Send menu* button.
  - Setup (Settings tab): the **catalog ID** from Commerce Manager (catalog connected to the WhatsApp account; the token needs `catalog_management`), the **payment configuration name** from WhatsApp Manager → Payment settings (Razorpay linked), then *Turn on* the shop button and the switch. The catalog is filled from the website by the Facebook for WooCommerce plugin (product ids like `FHB_123` are matched to the app by SKU); customers are charged the prices in Inventory.

### Google Ads

Ads → Google opens on **Start here**. Code: `server/google-plan.ts`, `src/pages/GoogleSmart.tsx`.

- **Start here**: how ready the account is, and why it isn't selling, most serious first. *Block them now* adds wasted searches as exact negative keywords to search and Performance Max campaigns.
- **Buyers**: products, states, cities, pincodes and hours from a year of paid website and WhatsApp orders. Ages and genders come from Meta's results, because orders carry neither. Pincodes can be marked High, Mid or Low income; well-known ones start with an estimate (`AREA_ESTIMATES`).
- **Map** (`src/pages/BuyerMap.tsx`, its own screen at `/marketing/buyers-map`, opened from Buyers): a sentence says what it shows; states burn hotter the more they buy, with lines from the unit in Kakkanad, or a dot per pincode coloured by area income. No map service or key is used: the shapes are in `shared/india-map.ts` and pincode places in `server/pincodes.txt`. Licences: `docs/third-party.md`.
- **Build my ad**: picks goal, places, ages, gender, income, keywords, negatives, click price and budget, each with its reason, then makes a draft with two ads. Created paused, as before.
- **Orders bidding** (Maximize conversions) is refused until Google has recorded a purchase or the owner confirms a test order. A limit per order is set after 15 purchases in 30 days.
- Search ads only show to people *in* the chosen places.

### Online store (WooCommerce) sync

With the `WOO_*` variables set, the CRM imports store customers (registered and guest checkouts) as leads with source **Online store**, matched by email. Each order appears on the customer's timeline; paid orders (processing/completed) set the lead's value to lifetime spend and move it to **Won**. Syncs run hourly and from the **Sync now** button on the Leads page. They never create duplicates and never overwrite owner, stage or notes edited in the CRM. Customer import is refused until `APP_PASSWORD` is set.

### Workflows (re-engagement emails via Resend)

The **Workflows** tab holds email sequences. A workflow picks an audience (customers who have ordered, leads who haven't, or everyone) and a number of quiet days (since the last order, or since being added). Every 15 minutes, active workflows:

1. end sequences early for anyone who ordered again (counted as **Ordered**), unsubscribed or was marked lost;
2. enrol everyone who now matches: one sequence per person at a time, never unsubscribed or lost contacts, and the same workflow again only after a new order;
3. send due emails inside the sending hours and under the daily limit. Each email has an idempotency key, so a retry can't send it twice.

Two ready-made sequences are added on first start, **paused**: "Win back quiet customers" (four emails over 21 days, 60 days after the last order) and "Nudge leads who haven't ordered" (three emails over 10 days). Edit them, preview them, send yourself a test, then switch them on. Workflows can't be switched on until Resend is set up and `APP_PASSWORD` is set.

Every email includes the postal address and a signed unsubscribe link (`/unsubscribe`), plus `List-Unsubscribe` headers for one-click unsubscribe in Gmail and other mail apps. The team can also unsubscribe someone from the lead panel.

## Orders

One board for website and offline (WhatsApp, B2B retail, direct) orders: **New → Shipped → Delivered**.

- **Import**: website orders come in with the store sync (every 10 minutes for recent changes). Orders still open from the last 14 days before go-live join the board; older ones are imported as history only (no stock taken, no messages). On-hold orders sit in New marked *Payment pending* and can't be shipped from the app until payment is confirmed.
- **New** orders show the batch codes they will be packed from (earliest expiry first) and whether stock on record covers them after older orders.
- **Shipping labels**: *Labels* at the top of New downloads one PDF for every order ready to ship; *Shipping label* inside an order does just that one. Pages are 150 × 100 mm with the company letterhead, so print at actual size (100%). Orders without an address are skipped. Contents are listed by SKU. Everything is solid black for thermal printers, including the seal (traced from `src/assets/kj-seal.png` by `scripts/trace-seal.mjs`). The letterhead text is in `shared/label-pdf.ts`.
- **Packing list** (Orders → *Packing list*): how many packs of each flavour the New orders need in total, by meat, with combos counted as the packs inside them. Orders waiting for payment are left out unless ticked. When finished packs are counted in Inventory it also shows how many to make. *Packed* on an order takes its packs off the totals for everyone; stock, the customer and the store only change at shipping. If a packed order's items change, it comes back on the list. Products not in Inventory, combos with no contents and orders with no items are shown to check by hand. *Copy for WhatsApp* and *Print* share it. Ticks on the flavour rows are only for that phone, that day.
- **Shipped**: reached when the store marks the order shipped or adds tracking, a courier webhook reports pickup or transit, or someone ships it in the app (Shiprocket, Nimbuspost, or another courier by name, with AWB and tracking link). Shipping takes the goods and packing supplies (courier bag by pouch count plus a label) out of stock, records the batch codes, and tells the store. If stock on record is short it still ships and is flagged.
- **Delivered**: when the store or courier says so, or automatically 96 hours after shipping unless flagged NDR or RTO. The store is set to Completed.
- **Zoho Books**: invoices come in as B2B retail orders with a Zoho badge, numbered by invoice (reference shown too), phones as +91, products matched by SKU or name. Paid invoices show *Paid*, others *B2B credit*; payments, edits (while still New) and voids in Zoho update the order; re-syncs never duplicate (unique on invoice id). The first sync imports all invoices as history and puts open ones from the last 14 days into New. History is read from the invoice list only; pipeline invoices are read in full, at most 40 per sync, so Zoho's daily API limit isn't hit. Drafts are skipped, and so are invoices whose reference is a website order number already in the app. Nothing is written back to Zoho.
- **Moving orders**: drag a card to another column (desktop) or use *Move to* in the order panel. Moving out of New opens the ship form. Moving back to New returns the stock taken at shipping to its lots and clears the courier details; moving Delivered back to Shipped switches off automatic delivery for that order.
- **Courier webhook**: the address is shown under the settings button on the Orders page (`/hooks/logistics/<token>`; the token comes from `SESSION_SECRET`). Matches orders by AWB, then order number. A New order with an AWB is shipped; missing courier details are filled in but never overwrite what the team typed.
- **Tracking from the store** (main source): the store's Shipment Tracker plugin saves the AWB, delivery partner and courier status on each order (`_bt_shipment_tracking`). Every 10 minutes the app reads changed store orders, plus shipped orders from the last 3 weeks still open (the plugin doesn't always change the modified date). A new AWB fills in the order and tells the customer; out for delivery, delivered, NDR and RTO move the order on. Nothing is written back to the store for these.
- **Shiprocket / Nimbuspost direct sync** (optional, off unless their logins are set; every 15 minutes, or *Check now* in Order settings): new Shiprocket shipments from the last 14 days are matched to orders by AWB, then order number, then a mobile number with exactly one recent order waiting for an AWB, and shipped with the AWB, delivery partner and tracking link. Shipped orders with a Shiprocket or Nimbuspost AWB are checked every 3 hours until delivered (out for delivery, delivered, NDR and RTO move the order). Orders the courier has reported on in the last 48 hours wait for the courier instead of the 96-hour automatic delivery. Responses are read loosely; confirm with real logins.
- **Shipping details to customers**: sent once the order is shipped *and* has an AWB, so orders shipped without one wait until it's added (cards show *Needs AWB*). WhatsApp (order updates switch) and email (*Shipping emails to customers* switch in Order settings) carry the courier, AWB and a tracking link: the courier's link when there is one, otherwise the order's own tracking page. AWBs found more than 96 hours after shipping, or for orders already delivered, don't send an "on its way" message.
- **Tracking page** `/t/<code>`: a private page per order with its progress, courier, AWB, the slip photo and a link to the courier's website. It shows no address, phone or email.
- **Slip photos**: for couriers that send a photo or screenshot of the AWB, add it in Ship or Edit tracking. The browser reads the text (tesseract.js, loaded only then) and suggests the tracking number and courier. The photo is stored in `uploads/awb`, shown on the tracking page and attached to the shipping email.
- **Order emails**: shipping details, out for delivery and failed delivery, once per order, sent every minute through Resend within `EMAIL_DAILY_CAP`. The store's own order emails aren't repeated.
- **WhatsApp**: order confirmed, shipped, out for delivery, delivered and failed-delivery messages are prepared once per order and event for +91 mobiles and shown on the order. They are sent when *Order updates* is switched on in the WhatsApp page.

**All orders, Online, Offline**: tabs at the top of Orders. Online is the website store; offline is Zoho Books invoices, WhatsApp, B2B retail and direct. *Board* shows the live pipeline; *All orders* lists every order (history and cancelled included) with search, stage filter and pages.

**Analytics** starts with sales from real orders for the last 12 months, switchable between online and offline together, online, or offline: total, this month vs last month, average order, customers and repeat customers, sales per month (online and offline stacked), where sales come from, best-selling products and top customers. A sale is any order that isn't cancelled, refunded or awaiting payment. Leads and pipeline figures follow below.

On phones the app opens on a **Home** screen with today's numbers and every section as a menu; the top bar's Home button returns to it.

## Inventory and purchases (ERP phase 1)

- **Inventory** lists every item in four stages: pre-production (meat, spices, sauces), post-production (pouches, absorbers, labels, nitrogen), packing (courier covers, boxes, shipping labels) and finished goods (jerky and combo packs). The catalogue is loaded once on first start with names and units only; stock, costs and reorder levels are entered by the team.
- Stock is held in **lots**, each with its own quantity, cost and expiry. Stock is always used first-expiry-first-out. Every change (purchase, opening stock, count correction, wastage, return) is written to a stock ledger shown on the item page.
- **Purchases** record supplier deliveries. Each line becomes a lot, and the item's weighted-average cost updates. Quantities are entered in the purchase unit (kg, l, pcs) and stored in the base unit (g, ml, pcs).
- **Alerts** show out-of-stock and low-stock items (when a reorder level is set) and lots that have expired or expire soon. See the stock app section below for the alerts that come from orders and staff counts.
- Combo packs (CMBO_BEEF, CMBO_ALL, CMBO_CHKN) hold no stock of their own; they show how many can be made from their contents.

- **Bills**: on Record purchase (and on any saved purchase) you can take a photo of the bill or pick one from the gallery, or upload a PDF. Photos are shrunk on the phone before upload. Files are stored in an `uploads` folder next to the database and only shown to signed-in users.

## Stock app for staff (`/stock`)

**Setup:** staff open `https://<app>/stock` on their phone and sign in with the shared app password. Then they use *Add to Home screen*, which installs it as **KJ Stock** with its own icon. It opens full screen.

**Daily use:**
- Each phone asks once for the staff member's name. It is saved on the phone and recorded with every entry.
- To make an entry, staff tap an item and choose **Add**, **Remove** or **Count**:
  - Quantities can be typed in the purchase unit (kg, l, pack) or the base unit.
  - Add and Remove each take a reason: received, returned, used, damaged or spoilt, sample or gift, other.
  - Added stock can carry a best-before date.
- Every entry changes stock at once through the same lots and stock ledger as purchases, production and shipped orders.
- Orders shipped in the app already take their jerky and packing off stock. Staff don't remove those by hand.

**Counts:**
- A **Count** sets stock to what is on the shelf.
- A count more than 10% away from the app's figure is flagged. The owner sees it under Inventory → *Stock app entries* and clicks **Checked** once it's confirmed.
- The first count of an item is recorded as opening stock, and is not flagged.

**Undo:** an entry can be undone for 48 hours, as long as the stock it added hasn't been used since.

**Free stock:** stock is held for New orders, with combo packs split into their pouches. *Free* is what's on hand minus what those orders need.

**Days left:** worked out from the last 30 days of use. That covers shipped orders, production and stock marked as used or as samples. Wastage doesn't count.

**Alerts:**
- **Out of stock**: only shown for items that are needed, meaning they are on reorder watch, being used, or needed by an order.
- **Short for orders**
- **Low stock**: free stock at or below the alert level. The alert level can be set from the phone or on the item page.
- **Runs out soon**: under 7 days left.
- **Count gap**
- **Expiry**: lots that have expired or expire soon.

Alerts show on the phone, on Inventory and on the Home screen.

## Production (ERP phase 2)

- **Recipes**: one per product. Choose the meat, the expected yield (dried weight as a % of raw), ingredients per kg of raw meat and packaging per pouch. The page shows the cost per pouch at today's average costs and the margin against the list price.
- **Batches** get codes like OGB001 and move Prep → Marination → Drying → Packing → Ready for sale.
  - *Start* takes the meat and ingredients out of stock (oldest expiry first). Quantities are filled from the recipe and can be changed.
  - *Finish packing* takes the packaging, adds the pouches to finished stock as a lot coded with the batch code, and sets best-before to the packing date plus the product's shelf life (180 days by default; editable per batch).
  - The true cost per pouch is what the batch actually used, at the cost of the lots it used.
- **Traceability**: a batch lists every lot that went into it; every lot on an item page lists the batches it went into, and finished lots link back to their batch.

### Backups

The server copies the database at every start (before any schema change) and once a day, into a `backups` folder next to the database file, keeping the newest 14. The Inventory page lists them with a download link and a "Back up now" button. Bill files are not inside these snapshots; they stay in the uploads folder. Customer data is never committed to Git. The git tag `v1.0-pre-erp` marks the code before the ERP work.

## Content studio (`/content`)

Plans, designs and posts social media for Instagram, Facebook and WhatsApp.

- **Plan with Claude** writes a few weeks of draft posts (format, slides, captions per channel, hashtags) from the brand kit, best sellers, live coupons and recent posts. Needs `ANTHROPIC_API_KEY`.
- **Images are drawn, not generated.** The browser draws each slide on a canvas from eight brand layouts (ribbon, stack, photo, heat, facts, quote, offer, seal) using the real pack shots and photos in the Library. Import them from the store with one button.
- **Copy check** flags stock phrases, risky claims ("no preservatives": the packs contain E250), too many emoji or hashtags.
- **Posting:** nothing goes out until the owner schedules it or presses Post now. Instagram and Facebook post through the Graph API; WhatsApp goes to opted-in contacts as the `kj_post_image` template (paid per message). WhatsApp Status has no API, so it is shared from a phone and marked as shared.
- **Scheduler** checks every minute. Posts more than 12 hours late (the app was asleep) are marked failed instead of going out late. A cron job that runs `curl -s -m 30 -o /dev/null $PUBLIC_URL/api/health` every 4 minutes keeps it awake (the host stops the app after 5 idle minutes, so every 5 is too slow; `-m` stops stuck calls piling up).
- Post images are public at `/m/<token>.jpg` (Meta has to fetch them); library images stay private.
- Finished posts can be picked as ad creatives in Marketing, Tests.

## Profit, alerts and Insights

- **Profit** (Business): a sale is an order that is not cancelled and is paid, on credit, or cash on delivery and delivered. Product cost comes from the lots shipped, else the average, else an estimate that is labelled as one. Courier cost is the figure from the Shiprocket or DTDC bill, receipt photo or what you type, else an estimate. Refunds and returned parcels are taken off.
- **Alerts** (Error log → Feeds & jobs): a background job that stops running, a feed that goes quiet and data gaps that would skew figures. A stopped job or feed is emailed once and noted in the morning summary.
- **Insights → Overview**: the last 30 days, what to do next, new against returning buyers and margin by month.
- **Insights → Customers**: value per customer, repeat rate, acquisition cost and monthly cohorts. Figures are sales that happened, not forecasts.
- **Insights → Segments**: message a segment by WhatsApp (approved marketing template) or email, or use it as a Meta or Google customer list. Part of the segment is left out, and both groups are compared over 30 days.
- **Insights → Website**: the funnel from product view to order, and follow-up of failed payments and unfinished checkouts. Needs the plugin below. The follow-up switches are off until you turn them on.
- **Insights → Competitors**: give a shop address (products are found from its sitemap) or single product pages. Read once a day, a few seconds apart, obeying robots.txt. Price per 100 g is compared with your own products by kind of meat; type a pack size where a page has none.
- **A customer's data** (open a lead): download it, or erase who they are. Order amounts and accounting entries are kept. Erase them in WooCommerce too.

### Store plugin

Zip `wordpress/kochin-crm-events`, upload it in WordPress → Plugins → Add new, activate it, then paste the address shown on Insights → Website into WooCommerce → CRM events. Checkout contact details are sent only when the shopper ticks the box.

### Email bounces

In Resend → Webhooks add `<PUBLIC_URL>/hooks/resend` for `email.bounced` and `email.complained`, and set its signing secret as `RESEND_WEBHOOK_SECRET`. Without it the address refuses every call.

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
