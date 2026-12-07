// Accounts module tables. Ledger rows and the audit trail cannot be changed or deleted (enforced by
// triggers); corrections are made with reversing journals. Posting on or before the lock date is refused.

export const SCHEMA_ACC = `
CREATE TABLE IF NOT EXISTS acc_accounts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  code        TEXT    NOT NULL UNIQUE,
  name        TEXT    NOT NULL,
  type        TEXT    NOT NULL CHECK (type IN ('asset','liability','equity','income','expense')),
  subtype     TEXT    NOT NULL,
  system_key  TEXT    UNIQUE,              -- stable handle used by automation, e.g. 'receivable'
  archived    INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS acc_parties (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL CHECK (kind IN ('customer','vendor','both')),
  name        TEXT    NOT NULL,
  gstin       TEXT,
  pan         TEXT,
  phone       TEXT,
  email       TEXT,
  state_code  TEXT,                        -- GST state code, '32' = Kerala
  tds_section TEXT,                        -- e.g. 194C, 194J
  lead_id     INTEGER,
  supplier_id INTEGER,
  notes       TEXT,
  created_at  TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS acc_journals (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  date        TEXT    NOT NULL,
  narration   TEXT    NOT NULL,
  source      TEXT    NOT NULL,            -- manual | opening | bank | woo | zoho | purchase | ...
  source_ref  TEXT,
  reverses_id INTEGER REFERENCES acc_journals(id),
  created_at  TEXT    NOT NULL,
  created_by  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acc_journals_date ON acc_journals(date);
CREATE INDEX IF NOT EXISTS idx_acc_journals_source ON acc_journals(source, source_ref);
CREATE UNIQUE INDEX IF NOT EXISTS idx_acc_journals_reverses ON acc_journals(reverses_id) WHERE reverses_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS acc_lines (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  journal_id  INTEGER NOT NULL REFERENCES acc_journals(id),
  account_id  INTEGER NOT NULL REFERENCES acc_accounts(id),
  debit       INTEGER NOT NULL DEFAULT 0 CHECK (debit >= 0),
  credit      INTEGER NOT NULL DEFAULT 0 CHECK (credit >= 0),
  party_id    INTEGER REFERENCES acc_parties(id),
  memo        TEXT,
  CHECK ((debit > 0) <> (credit > 0))
);
CREATE INDEX IF NOT EXISTS idx_acc_lines_journal ON acc_lines(journal_id);
CREATE INDEX IF NOT EXISTS idx_acc_lines_account ON acc_lines(account_id);
CREATE INDEX IF NOT EXISTS idx_acc_lines_party ON acc_lines(party_id);

-- Append-only, hash-chained: each row's hash covers the previous row's hash.
CREATE TABLE IF NOT EXISTS acc_audit (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  at          TEXT    NOT NULL,
  actor       TEXT    NOT NULL,
  action      TEXT    NOT NULL,
  entity      TEXT    NOT NULL,
  entity_id   INTEGER,
  detail      TEXT    NOT NULL,
  prev_hash   TEXT    NOT NULL,
  hash        TEXT    NOT NULL
);

CREATE TRIGGER IF NOT EXISTS acc_journals_no_update BEFORE UPDATE ON acc_journals
BEGIN SELECT RAISE(ABORT, 'Journals cannot be changed; post a reversal instead'); END;
CREATE TRIGGER IF NOT EXISTS acc_journals_no_delete BEFORE DELETE ON acc_journals
BEGIN SELECT RAISE(ABORT, 'Journals cannot be deleted; post a reversal instead'); END;
CREATE TRIGGER IF NOT EXISTS acc_lines_no_update BEFORE UPDATE ON acc_lines
BEGIN SELECT RAISE(ABORT, 'Journal lines cannot be changed'); END;
CREATE TRIGGER IF NOT EXISTS acc_lines_no_delete BEFORE DELETE ON acc_lines
BEGIN SELECT RAISE(ABORT, 'Journal lines cannot be deleted'); END;
CREATE TRIGGER IF NOT EXISTS acc_audit_no_update BEFORE UPDATE ON acc_audit
BEGIN SELECT RAISE(ABORT, 'Audit trail is append-only'); END;
CREATE TRIGGER IF NOT EXISTS acc_audit_no_delete BEFORE DELETE ON acc_audit
BEGIN SELECT RAISE(ABORT, 'Audit trail is append-only'); END;
CREATE TRIGGER IF NOT EXISTS acc_journals_lock BEFORE INSERT ON acc_journals
WHEN NEW.date <= COALESCE((SELECT value FROM settings WHERE key = 'acc_lock_date'), '')
BEGIN SELECT RAISE(ABORT, 'That period is locked'); END;
`;

// Bank accounts, imported statements and statement lines. Statement lines are working data (they get
// categorised and matched); they reach the books only as posted journals.
export const SCHEMA_ACC_BANK = `
CREATE TABLE IF NOT EXISTS acc_bank_accounts (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id   INTEGER NOT NULL UNIQUE REFERENCES acc_accounts(id),
  bank         TEXT    NOT NULL,            -- parser id: hdfc | generic
  number_last4 TEXT,
  feed         TEXT    NOT NULL DEFAULT 'file', -- file | aa (Account Aggregator, later)
  created_at   TEXT    NOT NULL
);

CREATE TABLE IF NOT EXISTS acc_statements (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_account_id INTEGER NOT NULL REFERENCES acc_bank_accounts(id),
  original_name   TEXT,
  stored_name     TEXT    NOT NULL,
  mime            TEXT    NOT NULL,
  size            INTEGER NOT NULL,
  sha256          TEXT    NOT NULL,
  parser          TEXT    NOT NULL,
  period_from     TEXT,
  period_to       TEXT,
  lines_total     INTEGER NOT NULL,
  lines_new       INTEGER NOT NULL,
  balance_breaks  INTEGER NOT NULL DEFAULT 0,
  imported_at     TEXT    NOT NULL,
  UNIQUE (bank_account_id, sha256)
);

CREATE TABLE IF NOT EXISTS acc_bank_lines (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  bank_account_id INTEGER NOT NULL REFERENCES acc_bank_accounts(id),
  statement_id    INTEGER REFERENCES acc_statements(id),
  date            TEXT    NOT NULL,
  value_date      TEXT,
  description     TEXT    NOT NULL,
  ref             TEXT,
  debit           INTEGER NOT NULL DEFAULT 0,
  credit          INTEGER NOT NULL DEFAULT 0,
  balance         INTEGER,
  fingerprint     TEXT    NOT NULL,
  status          TEXT    NOT NULL DEFAULT 'new', -- new | categorized | posted | ignored
  category_id     INTEGER REFERENCES acc_accounts(id),
  party_id        INTEGER REFERENCES acc_parties(id),
  rule_id         INTEGER,
  journal_id      INTEGER REFERENCES acc_journals(id),
  created_at      TEXT    NOT NULL,
  UNIQUE (bank_account_id, fingerprint)
);
CREATE INDEX IF NOT EXISTS idx_acc_bank_lines_date ON acc_bank_lines(bank_account_id, date);
CREATE INDEX IF NOT EXISTS idx_acc_bank_lines_status ON acc_bank_lines(status);
`;

// Categorisation rules: a statement line whose description contains `pattern` (both normalised to
// upper-case words) goes to `account_id`. Learned rules come from the owner's corrections.
export const SCHEMA_ACC_RULES = `
CREATE TABLE IF NOT EXISTS acc_rules (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern     TEXT    NOT NULL,
  direction   TEXT    NOT NULL DEFAULT 'any' CHECK (direction IN ('any','debit','credit')),
  min_amount  INTEGER,
  max_amount  INTEGER,
  account_id  INTEGER NOT NULL REFERENCES acc_accounts(id),
  party_id    INTEGER REFERENCES acc_parties(id),
  origin      TEXT    NOT NULL DEFAULT 'manual', -- builtin | learned | manual
  active      INTEGER NOT NULL DEFAULT 1,
  hits        INTEGER NOT NULL DEFAULT 0,
  created_at  TEXT    NOT NULL,
  UNIQUE (pattern, direction)
);
`;

// Reconciliation: which ledger line (on the bank's ledger account) a statement line is matched to.
export const SCHEMA_ACC_RECON = `
CREATE TABLE IF NOT EXISTS acc_recon (
  bank_line_id   INTEGER NOT NULL UNIQUE REFERENCES acc_bank_lines(id),
  ledger_line_id INTEGER NOT NULL UNIQUE REFERENCES acc_lines(id),
  method         TEXT    NOT NULL, -- posted | auto | manual
  matched_at     TEXT    NOT NULL
);
INSERT OR IGNORE INTO acc_recon (bank_line_id, ledger_line_id, method, matched_at)
  SELECT bl.id, l.id, 'posted', bl.created_at FROM acc_bank_lines bl
  JOIN acc_bank_accounts b ON b.id = bl.bank_account_id
  JOIN acc_lines l ON l.journal_id = bl.journal_id AND l.account_id = b.account_id
  WHERE bl.status = 'posted';
`;

// Sales invoices (bills of supply: a composition dealer charges no GST) and supplier bills, with
// payments. Posting creates ledger journals; a posted document is voided (reversed), never edited.
export const SCHEMA_ACC_DOCS = `
CREATE TABLE IF NOT EXISTS acc_docs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  kind        TEXT    NOT NULL CHECK (kind IN ('invoice','bill')),
  number      TEXT    NOT NULL,
  party_id    INTEGER NOT NULL REFERENCES acc_parties(id),
  date        TEXT    NOT NULL,
  due_date    TEXT    NOT NULL,
  status      TEXT    NOT NULL DEFAULT 'posted', -- posted | void
  total       INTEGER NOT NULL,
  tax_total   INTEGER NOT NULL DEFAULT 0,        -- bills: GST paid to the supplier (a cost; no input credit)
  notes       TEXT,
  source      TEXT,                              -- manual | woo | zoho | purchase
  source_ref  TEXT,
  journal_id  INTEGER REFERENCES acc_journals(id),
  void_journal_id INTEGER REFERENCES acc_journals(id),
  created_at  TEXT    NOT NULL,
  UNIQUE (kind, party_id, number)
);
CREATE INDEX IF NOT EXISTS idx_acc_docs_party ON acc_docs(party_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_acc_docs_source ON acc_docs(source, source_ref) WHERE source_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS acc_doc_lines (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id      INTEGER NOT NULL REFERENCES acc_docs(id),
  description TEXT    NOT NULL,
  hsn         TEXT,
  qty         REAL    NOT NULL DEFAULT 1,
  rate        INTEGER NOT NULL,                  -- paise per unit, before tax
  taxable     INTEGER NOT NULL,                  -- qty x rate
  gst_rate    REAL    NOT NULL DEFAULT 0,        -- bills only, percent
  tax         INTEGER NOT NULL DEFAULT 0,
  account_id  INTEGER NOT NULL REFERENCES acc_accounts(id)
);

CREATE TABLE IF NOT EXISTS acc_payments (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id      INTEGER NOT NULL REFERENCES acc_docs(id),
  date        TEXT    NOT NULL,
  amount      INTEGER NOT NULL,                  -- settles this much of the document (incl. TDS)
  tds         INTEGER NOT NULL DEFAULT 0,        -- part of amount withheld as TDS
  tds_section TEXT,
  account_id  INTEGER NOT NULL REFERENCES acc_accounts(id), -- bank or cash
  reference   TEXT,
  journal_id  INTEGER REFERENCES acc_journals(id),
  void_journal_id INTEGER REFERENCES acc_journals(id),
  created_at  TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acc_payments_doc ON acc_payments(doc_id);
`;

// What auto-posting has already booked for each order or purchase, so a re-run only books changes.
export const SCHEMA_ACC_AUTOPOST = `
CREATE TABLE IF NOT EXISTS acc_autopost (
  source      TEXT    NOT NULL,  -- order | purchase
  source_id   INTEGER NOT NULL,
  fingerprint TEXT    NOT NULL,  -- what was booked; a change means reverse and re-book
  journal_id  INTEGER REFERENCES acc_journals(id),
  doc_id      INTEGER REFERENCES acc_docs(id),
  posted_at   TEXT    NOT NULL,
  PRIMARY KEY (source, source_id)
);
`;

// Expenses paid directly (no supplier bill) and receipt/document attachments.
export const SCHEMA_ACC_EXPENSES = `
CREATE TABLE IF NOT EXISTS acc_expenses (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  date         TEXT    NOT NULL,
  party_id     INTEGER REFERENCES acc_parties(id),
  account_id   INTEGER NOT NULL REFERENCES acc_accounts(id),  -- what it was for
  paid_from_id INTEGER NOT NULL REFERENCES acc_accounts(id),  -- bank, cash, card, or owner's capital
  amount       INTEGER NOT NULL,                              -- total paid, GST included
  tax          INTEGER NOT NULL DEFAULT 0,                    -- GST inside amount (cost; no input credit)
  description  TEXT    NOT NULL,
  reference    TEXT,
  journal_id   INTEGER REFERENCES acc_journals(id),
  void_journal_id INTEGER REFERENCES acc_journals(id),
  created_at   TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acc_expenses_date ON acc_expenses(date);

CREATE TABLE IF NOT EXISTS acc_attachments (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  entity        TEXT    NOT NULL,  -- expense | doc
  entity_id     INTEGER NOT NULL,
  stored_name   TEXT    NOT NULL,
  original_name TEXT,
  mime          TEXT    NOT NULL,
  size          INTEGER NOT NULL,
  created_at    TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_acc_attachments_entity ON acc_attachments(entity, entity_id);
`;

// Fixed asset register and yearly depreciation postings.
export const SCHEMA_ACC_ASSETS = `
CREATE TABLE IF NOT EXISTS acc_assets (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT    NOT NULL,
  account_id     INTEGER NOT NULL REFERENCES acc_accounts(id), -- the fixed asset account (1510…)
  purchase_date  TEXT    NOT NULL,
  put_to_use     TEXT    NOT NULL,
  cost           INTEGER NOT NULL,
  salvage        INTEGER NOT NULL DEFAULT 0,
  method         TEXT    NOT NULL CHECK (method IN ('wdv','slm')),
  rate           REAL    NOT NULL,          -- wdv: % a year; slm: useful life in years
  journal_id     INTEGER REFERENCES acc_journals(id), -- purchase entry, when made here
  disposed_on    TEXT,
  notes          TEXT,
  created_at     TEXT    NOT NULL
);
CREATE TABLE IF NOT EXISTS acc_depreciation (
  asset_id    INTEGER NOT NULL REFERENCES acc_assets(id),
  fy_start    TEXT    NOT NULL,
  amount      INTEGER NOT NULL,
  journal_id  INTEGER NOT NULL REFERENCES acc_journals(id),
  PRIMARY KEY (asset_id, fy_start)
);
`;

export const SCHEMA_ACC_BUDGETS = `
CREATE TABLE IF NOT EXISTS acc_budgets (
  account_id INTEGER NOT NULL REFERENCES acc_accounts(id),
  month      TEXT    NOT NULL,  -- YYYY-MM
  amount     INTEGER NOT NULL,  -- paise; income and expense both positive
  PRIMARY KEY (account_id, month)
);
`;
