import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { SCHEMA_CONTENT, migrateContent } from './content.ts';
import { migrateVideoAuto } from './content-video-auto.ts';
import { SCHEMA_VIDEO } from './content-video.ts';
import { SCHEMA_HEALTH, SCHEMA_INSIGHTS, SCHEMA_RECOVERY, SCHEMA_SEGMENTS, SCHEMA_COMPETITORS } from './insights-schema.ts';
import { SCHEMA_ACC, SCHEMA_ACC_BANK, SCHEMA_ACC_ASSETS, SCHEMA_ACC_AUTOPOST, SCHEMA_ACC_BUDGETS, SCHEMA_ACC_DOCS, SCHEMA_ACC_EXPENSES, SCHEMA_ACC_RECON, SCHEMA_ACC_RULES } from './acc-schema.ts';

export type Db = DatabaseSync;

export const DEFAULT_DB_PATH = path.resolve(process.env.DATABASE_PATH ?? 'data/crm.db');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS leads (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  first_name          TEXT    NOT NULL,
  last_name           TEXT    NOT NULL,
  email               TEXT    NOT NULL,
  phone               TEXT,
  company             TEXT    NOT NULL,
  title               TEXT,
  source              TEXT    NOT NULL,
  stage               TEXT    NOT NULL,
  value               REAL    NOT NULL DEFAULT 0,
  owner               TEXT    NOT NULL,
  notes               TEXT,
  expected_close_date TEXT,
  created_at          TEXT    NOT NULL,
  updated_at          TEXT    NOT NULL,
  stage_changed_at    TEXT    NOT NULL,
  closed_at           TEXT
);

CREATE INDEX IF NOT EXISTS idx_leads_stage   ON leads(stage);
CREATE INDEX IF NOT EXISTS idx_leads_owner   ON leads(owner);
CREATE INDEX IF NOT EXISTS idx_leads_created ON leads(created_at);

CREATE TABLE IF NOT EXISTS activities (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id     INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  type        TEXT    NOT NULL,
  description TEXT    NOT NULL,
  created_at  TEXT    NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_activities_lead    ON activities(lead_id);
CREATE INDEX IF NOT EXISTS idx_activities_created ON activities(created_at);
`;

// Later additions. Each runs once: columns are only added when missing.
const LEAD_COLUMNS: [string, string][] = [
  ['external_source', 'TEXT'], // e.g. 'woocommerce' for leads imported from the online store
  ['external_id', 'TEXT'], // stable id in that system (lower-cased email for WooCommerce)
  ['orders_count', 'INTEGER NOT NULL DEFAULT 0'], // paid store orders
  ['last_order_at', 'TEXT'],
  ['email_opt_out_at', 'TEXT'], // unsubscribed from workflow emails
];

const SCHEMA_V2 = `
CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_external ON leads(external_source, external_id)
  WHERE external_source IS NOT NULL;

CREATE TABLE IF NOT EXISTS store_orders (
  source     TEXT    NOT NULL,
  order_id   INTEGER NOT NULL,
  lead_id    INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  number     TEXT    NOT NULL,
  status     TEXT    NOT NULL,
  total      REAL    NOT NULL,
  currency   TEXT    NOT NULL,
  created_at TEXT    NOT NULL,
  PRIMARY KEY (source, order_id)
);
CREATE INDEX IF NOT EXISTS idx_store_orders_lead ON store_orders(lead_id);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

// Workflows: automated email sequences for re-engaging quiet customers and leads.
const SCHEMA_V3 = `
CREATE TABLE IF NOT EXISTS workflows (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT    NOT NULL,
  description   TEXT,
  audience      TEXT    NOT NULL,
  inactive_days INTEGER NOT NULL,
  status        TEXT    NOT NULL DEFAULT 'paused',
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS workflow_steps (
  workflow_id  INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  position     INTEGER NOT NULL,
  delay_days   INTEGER NOT NULL,
  subject      TEXT    NOT NULL,
  body         TEXT    NOT NULL,
  button_label TEXT,
  PRIMARY KEY (workflow_id, position)
);

CREATE TABLE IF NOT EXISTS workflow_enrollments (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id  INTEGER NOT NULL REFERENCES workflows(id) ON DELETE CASCADE,
  lead_id      INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
  status       TEXT    NOT NULL,
  next_step    INTEGER NOT NULL DEFAULT 0,
  next_send_at TEXT,
  enrolled_at  TEXT    NOT NULL,
  ended_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_enrollments_due      ON workflow_enrollments(status, next_send_at);
CREATE INDEX IF NOT EXISTS idx_enrollments_lead     ON workflow_enrollments(lead_id);
CREATE INDEX IF NOT EXISTS idx_enrollments_workflow ON workflow_enrollments(workflow_id);

CREATE TABLE IF NOT EXISTS email_sends (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workflow_id   INTEGER REFERENCES workflows(id) ON DELETE SET NULL,
  enrollment_id INTEGER REFERENCES workflow_enrollments(id) ON DELETE SET NULL,
  lead_id       INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  step_position INTEGER,
  to_email      TEXT    NOT NULL,
  subject       TEXT    NOT NULL,
  status        TEXT    NOT NULL,
  provider_id   TEXT,
  error         TEXT,
  sent_at       TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_sends_time     ON email_sends(sent_at);
CREATE INDEX IF NOT EXISTS idx_email_sends_workflow ON email_sends(workflow_id);
`;

// ERP phase 1: item master, stock lots, the stock ledger, suppliers and purchases.
// Quantities are stored in each item's base unit (g, ml, pcs, ...). Stock on hand is the sum of
// remaining quantity across an item's lots; every change is also written to stock_movements.
const SCHEMA_ERP1 = `
CREATE TABLE IF NOT EXISTS items (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  sku             TEXT    NOT NULL UNIQUE,
  name            TEXT    NOT NULL,
  stage           TEXT    NOT NULL,             -- pre_production | post_production | packing | finished
  category        TEXT    NOT NULL,
  unit            TEXT    NOT NULL,             -- base unit used everywhere: g, ml, pcs, cylinder, roll, labels
  purchase_unit   TEXT    NOT NULL,             -- what suppliers sell: kg, l, pcs, ...
  purchase_factor REAL    NOT NULL DEFAULT 1,   -- base units per purchase unit (1 kg = 1000 g)
  reorder_level   REAL,                         -- base units; NULL = no low-stock alert
  unit_cost       REAL    NOT NULL DEFAULT 0,   -- weighted average cost per base unit
  regulated       INTEGER NOT NULL DEFAULT 0,   -- curing agents with strict dosing rules
  cold_storage    INTEGER NOT NULL DEFAULT 0,
  shelf_life_days INTEGER,                      -- finished goods: best-before offset for new batches
  pack_grams      REAL,                         -- finished goods: net weight per pouch
  sale_price      REAL,                         -- finished goods: list price
  is_bundle       INTEGER NOT NULL DEFAULT 0,
  notes           TEXT,
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_stage ON items(stage);

CREATE TABLE IF NOT EXISTS bundle_components (
  bundle_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  component_id INTEGER NOT NULL REFERENCES items(id),
  quantity     REAL    NOT NULL,
  PRIMARY KEY (bundle_id, component_id)
);

CREATE TABLE IF NOT EXISTS suppliers (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  contact    TEXT,
  phone      TEXT,
  email      TEXT,
  gstin      TEXT,
  notes      TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS purchases (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  supplier_id  INTEGER REFERENCES suppliers(id),
  invoice_ref  TEXT,
  purchased_at TEXT NOT NULL,
  notes        TEXT,
  total        REAL NOT NULL DEFAULT 0,
  created_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stock_lots (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id            INTEGER NOT NULL REFERENCES items(id),
  lot_code           TEXT    NOT NULL,          -- supplier lot, batch code, or generated
  quantity_received  REAL    NOT NULL,
  quantity_remaining REAL    NOT NULL,
  unit_cost          REAL    NOT NULL DEFAULT 0, -- per base unit
  received_at        TEXT    NOT NULL,
  expires_at         TEXT,
  source             TEXT    NOT NULL,          -- purchase | opening | adjustment | production
  purchase_id        INTEGER REFERENCES purchases(id),
  batch_id           INTEGER,
  created_at         TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lots_item ON stock_lots(item_id, quantity_remaining);

CREATE TABLE IF NOT EXISTS purchase_lines (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id INTEGER NOT NULL REFERENCES purchases(id) ON DELETE CASCADE,
  item_id     INTEGER NOT NULL REFERENCES items(id),
  lot_id      INTEGER REFERENCES stock_lots(id),
  quantity    REAL    NOT NULL,   -- in purchase units
  unit_price  REAL    NOT NULL,   -- per purchase unit
  line_total  REAL    NOT NULL
);

CREATE TABLE IF NOT EXISTS stock_movements (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id    INTEGER NOT NULL REFERENCES items(id),
  lot_id     INTEGER REFERENCES stock_lots(id),
  change     REAL    NOT NULL,    -- signed, base units
  reason     TEXT    NOT NULL,    -- purchase | opening | adjustment | wastage | production_use | production_output | order | dispatch | return | consignment
  ref_type   TEXT,
  ref_id     INTEGER,
  unit_cost  REAL,
  note       TEXT,
  created_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_movements_item ON stock_movements(item_id, created_at);
CREATE INDEX IF NOT EXISTS idx_movements_ref  ON stock_movements(ref_type, ref_id);
`;

// Photos and PDFs of supplier bills. Files live on disk in an uploads folder next to the database;
// purchase_id stays NULL between upload and saving the purchase.
const SCHEMA_ERP_BILLS = `
CREATE TABLE IF NOT EXISTS purchase_bills (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  purchase_id   INTEGER REFERENCES purchases(id) ON DELETE SET NULL,
  stored_name   TEXT    NOT NULL UNIQUE,
  original_name TEXT,
  mime          TEXT    NOT NULL,
  size          INTEGER NOT NULL,
  created_at    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bills_purchase ON purchase_bills(purchase_id);
`;

// ERP phase 2: recipes (bill of materials) and production batches.
// Recipe lines are per kg of raw meat (ingredients) or per pouch (packaging), in each item's base unit.
const SCHEMA_ERP2 = `
CREATE TABLE IF NOT EXISTS recipes (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  product_id   INTEGER NOT NULL UNIQUE REFERENCES items(id),
  meat_item_id INTEGER REFERENCES items(id),
  yield_pct    REAL,                 -- dried weight as % of raw meat weight
  notes        TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS recipe_lines (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  recipe_id INTEGER NOT NULL REFERENCES recipes(id) ON DELETE CASCADE,
  item_id   INTEGER NOT NULL REFERENCES items(id),
  basis     TEXT    NOT NULL,        -- per_kg_meat | per_pouch
  quantity  REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recipe_lines ON recipe_lines(recipe_id);

CREATE TABLE IF NOT EXISTS production_batches (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  code            TEXT    NOT NULL UNIQUE,   -- e.g. OGB001
  product_id      INTEGER NOT NULL REFERENCES items(id),
  meat_item_id    INTEGER REFERENCES items(id),
  status          TEXT    NOT NULL,          -- prep | marination | drying | packing | ready | cancelled
  raw_meat_g      REAL    NOT NULL,
  expected_yield_pct REAL,
  dried_g         REAL,
  pouches         INTEGER,
  started_at      TEXT    NOT NULL,
  packed_at       TEXT,
  best_before     TEXT,
  notes           TEXT,
  ingredient_cost REAL    NOT NULL DEFAULT 0,
  packaging_cost  REAL    NOT NULL DEFAULT 0,
  output_lot_id   INTEGER REFERENCES stock_lots(id),
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_batches_product ON production_batches(product_id);

CREATE TABLE IF NOT EXISTS batch_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id   INTEGER NOT NULL REFERENCES production_batches(id) ON DELETE CASCADE,
  status     TEXT    NOT NULL,
  note       TEXT,
  created_at TEXT    NOT NULL
);
`;

// Orders pipeline: website (WooCommerce) and offline orders, New → Shipped → Delivered.
// WhatsApp messages: order updates, payment reminders, lead follow-ups and offers.
// Prepared once per idem_key; the sender picks up 'queued' rows once send_after has passed.
const notificationsTable = (name: string) => `
CREATE TABLE IF NOT EXISTS ${name} (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id     INTEGER REFERENCES orders(id) ON DELETE CASCADE,
  lead_id      INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  broadcast_id INTEGER REFERENCES wa_broadcasts(id) ON DELETE SET NULL,
  event        TEXT    NOT NULL,
  category     TEXT    NOT NULL DEFAULT 'utility', -- utility | marketing
  phone        TEXT,
  name         TEXT,
  payload      TEXT    NOT NULL,
  idem_key     TEXT    NOT NULL UNIQUE,
  status       TEXT    NOT NULL,                   -- logged | queued | skipped | sent | delivered | read | failed
  error        TEXT,
  created_at   TEXT    NOT NULL,
  send_after   TEXT,
  attempts     INTEGER NOT NULL DEFAULT 0,
  provider_id  TEXT,
  sent_at      TEXT,
  status_at    TEXT
);`;
const NOTIFICATIONS_TABLE = notificationsTable('notifications');

const SCHEMA_WA_INDEXES = `
CREATE INDEX IF NOT EXISTS idx_notifications_due      ON notifications(status, send_after);
CREATE INDEX IF NOT EXISTS idx_notifications_order    ON notifications(order_id);
CREATE INDEX IF NOT EXISTS idx_notifications_lead     ON notifications(lead_id);
CREATE INDEX IF NOT EXISTS idx_notifications_provider ON notifications(provider_id);
CREATE INDEX IF NOT EXISTS idx_notifications_created  ON notifications(created_at);
`;

const SCHEMA_WA = `
-- One row per WhatsApp number we know about: consent and opt-outs.
CREATE TABLE IF NOT EXISTS wa_contacts (
  phone                  TEXT PRIMARY KEY,   -- +91XXXXXXXXXX
  name                   TEXT,
  opt_in_at              TEXT,               -- agreed to offers on WhatsApp
  opt_in_source          TEXT,               -- app | whatsapp
  opted_out_at           TEXT,               -- replied STOP: no automated messages at all
  marketing_opted_out_at TEXT,               -- stopped offers only
  last_inbound_at        TEXT,
  updated_at             TEXT NOT NULL
);

-- Messages customers send to the business number: the WhatsApp inbox.
CREATE TABLE IF NOT EXISTS wa_inbound (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  phone         TEXT    NOT NULL,
  wa_message_id TEXT    UNIQUE,
  type          TEXT    NOT NULL,   -- text | image | document | audio | video | sticker | location | reaction | button | other
  text          TEXT,
  media_id      TEXT,
  media_mime    TEXT,
  filename      TEXT,
  created_at    TEXT    NOT NULL,
  read_at       TEXT                -- seen by the team
);
CREATE INDEX IF NOT EXISTS idx_wa_inbound_phone ON wa_inbound(phone, created_at);

CREATE TABLE IF NOT EXISTS wa_broadcasts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  template   TEXT    NOT NULL,
  language   TEXT    NOT NULL,
  params     TEXT    NOT NULL,
  audience   TEXT    NOT NULL,
  days       INTEGER,
  recipients INTEGER NOT NULL,
  created_at TEXT    NOT NULL
);
`;

// Order emails to customers (shipping details and delivery updates). One per order and event.
const SCHEMA_ORDER_EMAILS = `
CREATE TABLE IF NOT EXISTS order_emails (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id    INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  event       TEXT    NOT NULL,
  to_email    TEXT,
  idem_key    TEXT    NOT NULL UNIQUE,
  status      TEXT    NOT NULL,             -- logged | queued | skipped | sent | failed
  error       TEXT,
  attempts    INTEGER NOT NULL DEFAULT 0,
  send_after  TEXT,
  provider_id TEXT,
  created_at  TEXT    NOT NULL,
  sent_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_order_emails_due   ON order_emails(status, send_after);
CREATE INDEX IF NOT EXISTS idx_order_emails_order ON order_emails(order_id);
`;

const SCHEMA_ORDERS = `
CREATE TABLE IF NOT EXISTS orders (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  channel         TEXT    NOT NULL,          -- website | whatsapp | offline_retail | direct
  external_source TEXT,                      -- woocommerce
  external_id     INTEGER,
  number          TEXT    NOT NULL,
  lead_id         INTEGER REFERENCES leads(id) ON DELETE SET NULL,
  customer_name   TEXT    NOT NULL,
  phone           TEXT,                      -- +91XXXXXXXXXX, or NULL when not a valid mobile
  phone_raw       TEXT,
  email           TEXT,
  address_1       TEXT,
  address_2       TEXT,
  city            TEXT,
  state           TEXT,
  postcode        TEXT,
  stage           TEXT    NOT NULL,          -- new | shipped | delivered | cancelled
  exception       TEXT,                      -- ndr | rto
  payment_status  TEXT    NOT NULL,          -- paid | pending | cod | credit | refunded | unpaid
  payment_method  TEXT,
  woo_status      TEXT,
  total           REAL    NOT NULL DEFAULT 0,
  currency        TEXT    NOT NULL DEFAULT 'INR',
  courier         TEXT,                      -- shiprocket | nimbuspost | other
  courier_name    TEXT,
  awb             TEXT,
  tracking_url    TEXT,
  history_only    INTEGER NOT NULL DEFAULT 0, -- imported from before go-live: no stock, no messages
  stock_status    TEXT,                      -- after shipping: ok | short
  notes           TEXT,
  placed_at       TEXT    NOT NULL,
  shipped_at      TEXT,
  delivered_at    TEXT,
  delivered_by    TEXT,                      -- app | woocommerce | courier | auto
  cancelled_at    TEXT,
  created_at      TEXT    NOT NULL,
  updated_at      TEXT    NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_external ON orders(external_source, external_id) WHERE external_source IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_stage ON orders(stage, placed_at);
CREATE INDEX IF NOT EXISTS idx_orders_awb ON orders(awb);

CREATE TABLE IF NOT EXISTS order_items (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id    INTEGER REFERENCES items(id),
  sku        TEXT    NOT NULL,
  name       TEXT    NOT NULL,
  quantity   REAL    NOT NULL,
  unit_price REAL    NOT NULL DEFAULT 0,
  line_total REAL    NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_order_items ON order_items(order_id);

CREATE TABLE IF NOT EXISTS order_events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  kind       TEXT    NOT NULL,
  note       TEXT,
  source     TEXT    NOT NULL,               -- app | woocommerce | courier | auto
  created_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_events ON order_events(order_id);

${NOTIFICATIONS_TABLE}

-- Changes to send back to WooCommerce; retried until the store accepts them.
CREATE TABLE IF NOT EXISTS woo_outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id   INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  action     TEXT    NOT NULL,               -- shipped | completed | processing | cancelled
  note       TEXT,
  attempts   INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT    NOT NULL,
  done_at    TEXT
);

CREATE TABLE IF NOT EXISTS logistics_webhooks (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  body        TEXT NOT NULL,
  order_id    INTEGER,
  result      TEXT NOT NULL
);
`;

function migrate(db: DatabaseSync) {
  db.exec(SCHEMA);
  const existing = new Set(
    (db.prepare('PRAGMA table_info(leads)').all() as { name: string }[]).map((c) => c.name),
  );
  for (const [name, type] of LEAD_COLUMNS) {
    if (!existing.has(name)) db.exec(`ALTER TABLE leads ADD COLUMN ${name} ${type}`);
  }
  db.exec(SCHEMA_V2);
  db.exec(SCHEMA_V3);
  db.exec(SCHEMA_ERP1);
  db.exec(SCHEMA_ERP_BILLS);
  db.exec(SCHEMA_ERP2);
  db.exec(SCHEMA_ORDERS);
  const orderCols = new Set((db.prepare('PRAGMA table_info(orders)').all() as { name: string }[]).map((c) => c.name));
  for (const [name, type] of ORDER_COLUMNS) {
    if (!orderCols.has(name)) db.exec(`ALTER TABLE orders ADD COLUMN ${name} ${type}`);
  }
  db.exec(SCHEMA_WA); // contacts and offers first: the messages table refers to them
  // WhatsApp messages were first order-only (order_id NOT NULL). Rebuild the table with the wider shape.
  const notifCols = db.prepare('PRAGMA table_info(notifications)').all() as { name: string; notnull: number }[];
  if (!notifCols.some((c) => c.name === 'lead_id')) {
    db.exec('BEGIN');
    try {
      db.exec(notificationsTable('notifications_v2'));
      db.exec(`INSERT INTO notifications_v2 (id, order_id, event, phone, payload, idem_key, status, error, created_at, sent_at)
               SELECT id, order_id, event, phone, payload, idem_key, status, error, created_at, sent_at FROM notifications`);
      db.exec('DROP TABLE notifications');
      db.exec('ALTER TABLE notifications_v2 RENAME TO notifications');
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  db.exec(SCHEMA_WA_INDEXES);
  db.exec(SCHEMA_ORDER_EMAILS);
  db.exec(SCHEMA_STOCK_ENTRIES);
  db.exec(SCHEMA_WA_USER_IDS);
  db.exec(SCHEMA_WA_CARTS);
  db.exec(SCHEMA_WA_AUTOMATION);
  db.exec(SCHEMA_SOCIAL_CHAT);
  db.exec(SCHEMA_INSIGHTS);
  db.exec(SCHEMA_HEALTH);
  db.exec(SCHEMA_RECOVERY);
  db.exec(SCHEMA_SEGMENTS);
  db.exec(SCHEMA_COMPETITORS);
  const watched = new Set((db.prepare('PRAGMA table_info(competitor_products)').all() as { name: string }[]).map((c) => c.name));
  if (!watched.has('shop_id')) db.exec('ALTER TABLE competitor_products ADD COLUMN shop_id INTEGER REFERENCES competitor_shops(id) ON DELETE CASCADE');
  if (!watched.has('ignored')) db.exec('ALTER TABLE competitor_products ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0');
  // The chat menu bot: where each person is in the menu, and which button they tapped.
  db.exec(`CREATE TABLE IF NOT EXISTS bot_sessions (
    channel    TEXT NOT NULL,            -- whatsapp | instagram | facebook | try
    user_key   TEXT NOT NULL,            -- phone or Meta user id
    state      TEXT,                     -- what the bot is waiting for, or null
    data       TEXT,                     -- JSON for that state
    misses     INTEGER NOT NULL DEFAULT 0, -- messages in a row it didn't understand
    last_in    INTEGER NOT NULL DEFAULT 0, -- the last customer message it looked at
    started_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (channel, user_key)
  )`);
  const waInCols = new Set((db.prepare('PRAGMA table_info(wa_inbound)').all() as { name: string }[]).map((c) => c.name));
  if (!waInCols.has('payload')) db.exec('ALTER TABLE wa_inbound ADD COLUMN payload TEXT');
  const socialCols = new Set((db.prepare('PRAGMA table_info(social_messages)').all() as { name: string }[]).map((c) => c.name));
  if (!socialCols.has('payload')) db.exec('ALTER TABLE social_messages ADD COLUMN payload TEXT'); // the button tapped
  if (!socialCols.has('body')) db.exec('ALTER TABLE social_messages ADD COLUMN body TEXT'); // the full message we send (JSON)
  db.exec(SCHEMA_ADS);
  const adCols = new Set((db.prepare('PRAGMA table_info(ad_objects)').all() as { name: string }[]).map((c) => c.name));
  if (!adCols.has('url_tags')) db.exec('ALTER TABLE ad_objects ADD COLUMN url_tags TEXT');
  const dailyCols = new Set((db.prepare('PRAGMA table_info(ad_daily)').all() as { name: string }[]).map((c) => c.name));
  for (const name of ['landing_views', 'video_views', 'engagements'])
    if (!dailyCols.has(name)) db.exec(`ALTER TABLE ad_daily ADD COLUMN ${name} REAL NOT NULL DEFAULT 0`);
  const actionCols = new Set((db.prepare('PRAGMA table_info(ad_actions)').all() as { name: string }[]).map((c) => c.name));
  const gAdCols = new Set((db.prepare('PRAGMA table_info(google_test_ads)').all() as { name: string }[]).map((c) => c.name));
  if (!gAdCols.has('campaign_id')) db.exec('ALTER TABLE google_test_ads ADD COLUMN campaign_id TEXT'); // picture tests: each ad its own
  if (!gAdCols.has('ad_group_id')) db.exec('ALTER TABLE google_test_ads ADD COLUMN ad_group_id TEXT');
  if (!actionCols.has('platform')) db.exec("ALTER TABLE ad_actions ADD COLUMN platform TEXT NOT NULL DEFAULT 'meta'");
  db.exec(SCHEMA_ACC);
  db.exec(SCHEMA_ACC_BANK);
  db.exec(SCHEMA_ACC_RULES);
  db.exec(SCHEMA_ACC_RECON);
  db.exec(SCHEMA_ACC_DOCS);
  db.exec(SCHEMA_ACC_AUTOPOST);
  db.exec(SCHEMA_ACC_EXPENSES);
  db.exec(SCHEMA_ACC_ASSETS);
  db.exec(SCHEMA_ACC_BUDGETS);
  db.exec(SCHEMA_CONTENT);
  migrateContent(db);
  db.exec(SCHEMA_VIDEO);
  migrateVideoAuto(db);
  // Zoho invoice ids were first stored as integers, which are too big to read back. Keep them as text.
  db.exec("UPDATE orders SET external_id = 'zb_' || external_id WHERE external_source = 'zoho_invoice' AND typeof(external_id) = 'integer'");
}

// Ad platforms (Meta, later Google): campaigns, ad sets and ads, and their results per day.
const SCHEMA_ADS = `
CREATE TABLE IF NOT EXISTS ad_objects (
  platform         TEXT NOT NULL,             -- meta | google
  id               TEXT NOT NULL,
  level            TEXT NOT NULL,             -- campaign | adset | ad
  parent_id        TEXT,                      -- an ad set's campaign, an ad's ad set
  campaign_id      TEXT,
  name             TEXT NOT NULL,
  status           TEXT,                      -- the platform's effective status (ACTIVE, PAUSED ...)
  objective        TEXT,
  daily_budget     REAL,                      -- in the account currency (rupees, not paise)
  lifetime_budget  REAL,
  headline         TEXT,
  body             TEXT,
  thumbnail_url    TEXT,
  link_url         TEXT,
  created_time     TEXT,
  updated_at       TEXT NOT NULL,
  PRIMARY KEY (platform, id)
);
CREATE INDEX IF NOT EXISTS idx_ad_objects_parent ON ad_objects(platform, parent_id);

CREATE TABLE IF NOT EXISTS ad_daily (
  platform        TEXT NOT NULL,
  ad_id           TEXT NOT NULL,
  date            TEXT NOT NULL,              -- YYYY-MM-DD in the ad account's time zone
  spend           REAL NOT NULL DEFAULT 0,
  impressions     INTEGER NOT NULL DEFAULT 0,
  reach           INTEGER NOT NULL DEFAULT 0,
  link_clicks     INTEGER NOT NULL DEFAULT 0,
  purchases       REAL NOT NULL DEFAULT 0,    -- as the platform reports them
  purchase_value  REAL NOT NULL DEFAULT 0,
  add_to_cart     REAL NOT NULL DEFAULT 0,
  checkouts       REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (platform, ad_id, date)
);
CREATE INDEX IF NOT EXISTS idx_ad_daily_date ON ad_daily(platform, date);

-- The store's discount codes (WooCommerce coupons), refreshed with the store sync.
CREATE TABLE IF NOT EXISTS store_coupons (
  code          TEXT PRIMARY KEY,             -- lower case
  amount        REAL NOT NULL DEFAULT 0,
  discount_type TEXT,                         -- percent | fixed_cart | fixed_product
  free_shipping INTEGER NOT NULL DEFAULT 0,
  usage_count   INTEGER NOT NULL DEFAULT 0,
  usage_limit   INTEGER,
  expires       TEXT,
  description   TEXT,
  status        TEXT,
  updated_at    TEXT NOT NULL
);

-- Meta results by age/gender, state and placement, per month (see server/audience.ts).
CREATE TABLE IF NOT EXISTS ad_audience (
  platform    TEXT NOT NULL,
  breakdown   TEXT NOT NULL,               -- age_gender | region | placement
  seg_a       TEXT NOT NULL,
  seg_b       TEXT NOT NULL DEFAULT '',
  month       TEXT NOT NULL,               -- YYYY-MM
  spend       REAL NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks      INTEGER NOT NULL DEFAULT 0,
  add_to_cart REAL NOT NULL DEFAULT 0,
  purchases   REAL NOT NULL DEFAULT 0,     -- as Meta counts them
  PRIMARY KEY (platform, breakdown, seg_a, seg_b, month)
);

-- Google Ads details for the last 90 days: search terms, keywords, ad groups, and results by device,
-- age, gender, state, hour and weekday (see server/google-insights.ts). Replaced on each read.
CREATE TABLE IF NOT EXISTS google_insights (
  kind        TEXT NOT NULL,               -- search_term | keyword | ad_group | device | age | gender | region | hour | weekday
  key         TEXT NOT NULL,
  label       TEXT NOT NULL,
  extra       TEXT,                        -- JSON: status, match type, quality score ...
  spend       REAL NOT NULL DEFAULT 0,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks      INTEGER NOT NULL DEFAULT 0,
  conversions REAL NOT NULL DEFAULT 0,     -- as Google counts them
  conv_value  REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (kind, key)
);

-- A discount code given to one campaign, so orders using it count for that campaign.
CREATE TABLE IF NOT EXISTS ad_coupons (
  platform    TEXT NOT NULL,
  campaign_id TEXT NOT NULL,
  code        TEXT NOT NULL,
  PRIMARY KEY (platform, campaign_id)
);

-- Creative tests built in the CRM (see shared/ad-tests.ts).
CREATE TABLE IF NOT EXISTS ad_tests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  settings     TEXT NOT NULL,              -- JSON AdTestInput
  status       TEXT NOT NULL DEFAULT 'draft',
  campaign_id  TEXT,
  autopilot    INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  created_at   TEXT NOT NULL,
  started_at   TEXT
);

CREATE TABLE IF NOT EXISTS ad_test_variants (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  test_id       INTEGER NOT NULL REFERENCES ad_tests(id) ON DELETE CASCADE,
  creative      TEXT NOT NULL,             -- JSON AdVariantInput
  adset_id      TEXT,
  creative_id   TEXT,
  ad_id         TEXT,
  paused_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_ad_test_variants_test ON ad_test_variants(test_id);

-- Creative tests in Google (see shared/google-tests.ts): one Search campaign, one ad per variant.
CREATE TABLE IF NOT EXISTS google_tests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  settings     TEXT NOT NULL,              -- JSON GoogleTestInput (+ end_date once created)
  status       TEXT NOT NULL DEFAULT 'draft',
  campaign_id  TEXT,
  ad_group_id  TEXT,
  autopilot    INTEGER NOT NULL DEFAULT 0,
  error        TEXT,
  created_at   TEXT NOT NULL,
  started_at   TEXT
);

CREATE TABLE IF NOT EXISTS google_test_ads (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  test_id       INTEGER NOT NULL REFERENCES google_tests(id) ON DELETE CASCADE,
  ad            TEXT NOT NULL,             -- JSON GoogleAdInput
  ad_id         TEXT,
  approval      TEXT,                      -- Google's review of the ad
  paused_reason TEXT,
  spend         REAL NOT NULL DEFAULT 0,   -- since the test started, from the last sync
  impressions   INTEGER NOT NULL DEFAULT 0,
  clicks        INTEGER NOT NULL DEFAULT 0,
  conversions   REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_google_test_ads_test ON google_test_ads(test_id);

-- The error log (server/error-log.ts): problems for the owner to read and fix.
-- WhatsApp chat orders: the website pay link made for each (server/chat-order.ts).
CREATE TABLE IF NOT EXISTS chat_pay_links (
  order_id    INTEGER PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  phone       TEXT NOT NULL,
  shipping    REAL NOT NULL DEFAULT 0,
  status      TEXT NOT NULL,              -- pending | sent | failed | closed
  attempts    INTEGER NOT NULL DEFAULT 0,
  url         TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL,
  sent_at     TEXT,
  reminded_at TEXT
);
-- Questions the chat bot couldn't answer, to turn into FAQs.
CREATE TABLE IF NOT EXISTS bot_unanswered (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel    TEXT NOT NULL,
  user_key   TEXT NOT NULL,
  text       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  done_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_bot_unanswered_open ON bot_unanswered(done_at, created_at);

CREATE TABLE IF NOT EXISTS prospect_searches (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  category   TEXT NOT NULL,
  query      TEXT NOT NULL,
  place      TEXT NOT NULL,
  source     TEXT NOT NULL,             -- google | osm | both
  found      INTEGER NOT NULL DEFAULT 0,
  new_count  INTEGER NOT NULL DEFAULT 0,
  error      TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS prospects (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  source           TEXT NOT NULL,       -- google | osm
  ext_id           TEXT NOT NULL,
  search_id        INTEGER,
  name             TEXT NOT NULL,
  category         TEXT NOT NULL,
  address          TEXT,
  city             TEXT,
  country          TEXT,
  phone            TEXT,
  website          TEXT,
  email            TEXT,
  email_source     TEXT,                -- listing | website
  email_checked_at TEXT,
  rating           REAL,
  reviews          INTEGER,
  lat              REAL,
  lng              REAL,
  score            INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'new', -- new | lead | skipped
  lead_id          INTEGER,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE (source, ext_id)
);
CREATE INDEX IF NOT EXISTS idx_prospects_status ON prospects(status, score);
CREATE TABLE IF NOT EXISTS outreach_campaigns (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL,
  steps       TEXT NOT NULL,            -- JSON: [{ day, subject, body }]
  status      TEXT NOT NULL DEFAULT 'active', -- active | paused
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outreach_enrollments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  campaign_id   INTEGER NOT NULL,
  lead_id       INTEGER NOT NULL,
  email         TEXT NOT NULL,
  step          INTEGER NOT NULL DEFAULT 0, -- the next step to send
  next_at       TEXT,
  status        TEXT NOT NULL,          -- active | replied | done | stopped | bounced | unsubscribed
  thread_id     TEXT,
  first_subject TEXT,
  last_msg_id   TEXT,                   -- RFC Message-ID of our last email, for threading
  checked_at    TEXT,
  started_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (campaign_id, lead_id)
);
CREATE INDEX IF NOT EXISTS idx_outreach_enr_due ON outreach_enrollments(status, next_at);
CREATE TABLE IF NOT EXISTS outreach_messages (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  enrollment_id INTEGER,
  lead_id       INTEGER NOT NULL,
  direction     TEXT NOT NULL,          -- out | in
  gmail_id      TEXT UNIQUE,
  thread_id     TEXT,
  rfc_id        TEXT,
  from_addr     TEXT,
  subject       TEXT,
  body          TEXT,
  at            TEXT NOT NULL,
  kind          TEXT,                   -- replies: interested | prices | samples | meeting | not_now | not_interested | unsubscribe | out_of_office | bounce | other
  summary       TEXT,
  draft         TEXT,
  draft_status  TEXT NOT NULL DEFAULT 'none', -- none | pending | sent | dismissed
  slots         TEXT                    -- JSON: meeting times offered
);
CREATE INDEX IF NOT EXISTS idx_outreach_msg_lead ON outreach_messages(lead_id, at);
CREATE TABLE IF NOT EXISTS outreach_optouts (
  email  TEXT PRIMARY KEY,
  reason TEXT,
  at     TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS outreach_meetings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id    INTEGER NOT NULL,
  event_id   TEXT,
  start_at   TEXT NOT NULL,
  minutes    INTEGER NOT NULL,
  link       TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS b2b_shops (
  party_id     INTEGER PRIMARY KEY,          -- acc_parties.id
  credit_limit REAL,                         -- rupees; NULL = no limit
  prices       TEXT,                         -- JSON: SKU -> rupees per pack
  reminders    INTEGER NOT NULL DEFAULT 1,
  updated_at   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS b2b_reminders (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id  INTEGER NOT NULL,
  sent_at TEXT NOT NULL,
  manual  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_b2b_reminders_doc ON b2b_reminders(doc_id);

CREATE TABLE IF NOT EXISTS error_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT NOT NULL,
  last_at     TEXT NOT NULL,
  count       INTEGER NOT NULL DEFAULT 1,
  area        TEXT NOT NULL,
  title       TEXT NOT NULL,
  message     TEXT NOT NULL,
  details     TEXT,
  link        TEXT,
  resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_error_log_open ON error_log(resolved_at, last_at);

-- Every change the app makes in an ad account, by the owner or by test mode.
CREATE TABLE IF NOT EXISTS ad_actions (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  test_id   INTEGER,
  at        TEXT NOT NULL,
  by        TEXT NOT NULL,                 -- owner | autopilot
  action    TEXT NOT NULL,
  object_id TEXT,
  detail    TEXT NOT NULL,
  ok        INTEGER NOT NULL
);
`;

// Stock entered by staff from the stock app: one row per add, remove or count, with who did it.
// The stock itself changes through lots and movements like everything else (ref_type 'stock_entry').
// WhatsApp's business-scoped user ids, remembered with the customer's number. Customers who adopt a
// WhatsApp username can arrive without a phone number; the id finds their chat.
const SCHEMA_WA_USER_IDS = `
CREATE TABLE IF NOT EXISTS wa_user_ids (
  user_id    TEXT PRIMARY KEY,
  phone      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

// Carts customers send from the WhatsApp shop. Each becomes an order once they give an address,
// and is paid inside WhatsApp (reference_id ties the payment to it).
const SCHEMA_WA_CARTS = `
CREATE TABLE IF NOT EXISTS wa_carts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  phone         TEXT    NOT NULL,
  wa_message_id TEXT    UNIQUE,
  lines         TEXT    NOT NULL,   -- JSON [{item_id, sku, name, quantity, unit_price}]
  note          TEXT,
  status        TEXT    NOT NULL,   -- awaiting_address | awaiting_payment | paid | needs_help | expired | replaced
  problem       TEXT,
  address       TEXT,               -- JSON from WhatsApp's address form
  subtotal      REAL    NOT NULL,
  shipping      REAL,
  total         REAL,
  order_id      INTEGER REFERENCES orders(id),
  reference_id  TEXT    UNIQUE,
  pay_sends     INTEGER NOT NULL DEFAULT 0,
  checked_at    TEXT,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL,
  paid_at       TEXT
);
CREATE INDEX IF NOT EXISTS idx_wa_carts_phone ON wa_carts(phone, created_at);
CREATE INDEX IF NOT EXISTS idx_wa_carts_status ON wa_carts(status);
`;

// The reply assistant's answers (one per customer message it looked at), and WhatsApp orders
// copied to the WooCommerce store so they can be packed and shipped from the website.
const SCHEMA_WA_AUTOMATION = `
CREATE TABLE IF NOT EXISTS wa_ai_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  phone      TEXT    NOT NULL,
  inbound_id INTEGER NOT NULL,      -- the latest customer message it looked at
  outcome    TEXT    NOT NULL,      -- replied | catalog | handoff | error | capped
  reply      TEXT,
  reason     TEXT,
  created_at TEXT    NOT NULL,
  UNIQUE (phone, inbound_id)
);
CREATE INDEX IF NOT EXISTS idx_wa_ai_runs_phone ON wa_ai_runs(phone, created_at);

CREATE TABLE IF NOT EXISTS wa_woo_push (
  order_id   INTEGER PRIMARY KEY REFERENCES orders(id),
  attempts   INTEGER NOT NULL DEFAULT 0,
  uncertain  INTEGER NOT NULL DEFAULT 0,   -- the last try may have reached the store: look before sending again
  last_error TEXT,
  last_try   TEXT,
  woo_id     INTEGER,
  woo_number TEXT,                       -- the store's order number (what Shiprocket shows)
  done_at    TEXT
);
`;

// Instagram and Facebook Messenger chats: messages both ways, the people writing, and the reply
// assistant's answers. user_id is Meta's id for the person on that channel (PSID or IGSID).
const SCHEMA_SOCIAL_CHAT = `
CREATE TABLE IF NOT EXISTS social_users (
  channel     TEXT NOT NULL,             -- facebook | instagram
  user_id     TEXT NOT NULL,
  name        TEXT,
  username    TEXT,                      -- Instagram handle
  welcomed_at TEXT,                      -- when the shop link went to them
  read_at     TEXT,                      -- the team last opened the chat
  created_at  TEXT NOT NULL,
  PRIMARY KEY (channel, user_id)
);
CREATE TABLE IF NOT EXISTS social_messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel    TEXT    NOT NULL,
  user_id    TEXT    NOT NULL,
  direction  TEXT    NOT NULL,          -- in | out
  kind       TEXT    NOT NULL,          -- customer | welcome | ai | contact | team
  mid        TEXT UNIQUE,               -- Meta's message id (repeated webhooks and echoes)
  text       TEXT,
  attachment TEXT,                      -- image | video | audio | file | share | story_mention ...
  attachment_url TEXT,
  status     TEXT    NOT NULL DEFAULT 'sent', -- in: received; out: queued | sent | failed
  error      TEXT,
  created_at TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_social_messages_user ON social_messages(channel, user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_social_messages_status ON social_messages(status);
CREATE TABLE IF NOT EXISTS social_ai_runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  channel    TEXT    NOT NULL,
  user_id    TEXT    NOT NULL,
  inbound_id INTEGER NOT NULL,
  outcome    TEXT    NOT NULL,          -- replied | handoff | none | error | capped
  reply      TEXT,
  reason     TEXT,
  created_at TEXT    NOT NULL,
  UNIQUE (channel, user_id, inbound_id)
);
`;

const SCHEMA_STOCK_ENTRIES = `
CREATE TABLE IF NOT EXISTS stock_entries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id     INTEGER NOT NULL REFERENCES items(id),
  mode        TEXT    NOT NULL,             -- add | remove | count
  quantity    REAL    NOT NULL,             -- base units entered (count: what is on the shelf)
  change      REAL    NOT NULL,             -- signed change applied to stock
  expected    REAL,                         -- count: the app's figure before
  reason      TEXT,
  note        TEXT,
  entered_by  TEXT,
  flagged     INTEGER NOT NULL DEFAULT 0,   -- count far from the app's figure
  reviewed_at TEXT,
  undone_at   TEXT,
  undone_by   TEXT,
  created_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stock_entries_item ON stock_entries(item_id, created_at);
`;

/** Order columns added after the orders table first shipped. */
const ORDER_COLUMNS: [string, string][] = [
  ['external_ref', 'TEXT'], // e.g. the Zoho Books invoice's reference number
  ['external_modified', 'TEXT'], // source system's last-modified time, to skip unchanged records
  ['auto_deliver_off', 'INTEGER NOT NULL DEFAULT 0'], // set when an order is moved back from Delivered
  ['tracking_photo', 'TEXT'], // stored file name of a photo of the AWB slip
  ['carrier_status', 'TEXT'], // latest status text from the courier or aggregator
  ['carrier_status_at', 'TEXT'],
  ['carrier_checked_at', 'TEXT'], // last time the aggregator was asked about this AWB
  ['track_code', 'TEXT'], // random code in the customer's tracking page link
  ['payment_ref', 'TEXT'], // Razorpay payment id or the customer's UPI transaction ref, from the store
  // Where a website order came from (WooCommerce order attribution): see shared/marketing.ts
  ['attr_channel', 'TEXT'], // meta_ads | meta_organic | google_ads | ... | unknown
  ['attr_source', 'TEXT'],
  ['attr_medium', 'TEXT'],
  ['attr_campaign', 'TEXT'], // utm_campaign: the Meta campaign id once the ads' URL tags are set up
  ['attr_term', 'TEXT'], // utm_term: the ad set id
  ['attr_content', 'TEXT'], // utm_content: the ad id
  ['coupon_codes', 'TEXT'], // discount codes used on the order, lower case, comma separated
  ['packed_at', 'TEXT'], // ticked off on the packing list, before shipping
  ['packed_items', 'TEXT'], // what was in it then, to notice a change afterwards (server/packing.ts)
  ['shipping_total', 'REAL'], // shipping the customer paid (website orders)
  ['manual_dispatch', 'INTEGER NOT NULL DEFAULT 0'], // handed to a courier counter by hand; the AWB comes from the receipt
  ['courier_cost', 'REAL'], // what the courier charged, typed on this order (bills and receipts: courier_charges)
  ['refund_amount', 'REAL'], // refunded in the store, in full or in part
];

/** Open (and migrate) a database. Pass ':memory:' for an ephemeral database in tests. */
export function openDb(file: string = DEFAULT_DB_PATH): Db {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  migrate(db);
  return db;
}

export function getSetting(db: Db, key: string): string | undefined {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value;
}

export function setSetting(db: Db, key: string, value: string) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
  ).run(key, value);
}

/** Run `fn` inside a transaction, rolling back if it throws. Nested calls join the outer transaction. */
export function transaction<T>(db: Db, fn: () => T): T {
  if (db.isTransaction) return fn();
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
