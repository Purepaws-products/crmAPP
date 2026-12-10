// Categorising bank statement lines and posting them to the ledger.
//  - Rules match words in the description (normalised), optionally by direction and amount range.
//  - Rule order: the owner's own rules (manual, learned) before built-ins, then the longest pattern.
//  - Correcting a line's category teaches a rule for its counterparty, and re-applies it to similar lines
//    that haven't been posted yet.
//  - Posting creates one journal per line: withdrawal = Dr category / Cr bank; deposit = Dr bank / Cr category.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { audit, getJournal, lockDate, postJournal, reverseJournal } from './accounts.ts';
import type { BankLine, Rule } from '../shared/accounts.ts';

const now = () => new Date().toISOString();
export const normText = (s: string) => ` ${s.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()} `;

// [pattern, direction, account code]
const BUILTIN: [string, 'any' | 'debit' | 'credit', string][] = [
  ['RAZORPAY', 'credit', '1210'],
  ['CASHFREE', 'credit', '1210'],
  ['PAYU', 'credit', '1210'],
  ['SHIPROCKET', 'credit', '1220'],
  ['SHIPROCKET', 'debit', '5100'],
  ['NIMBUSPOST', 'debit', '5100'],
  ['NIMBUS POST', 'debit', '5100'],
  ['DELHIVERY', 'debit', '5100'],
  ['DTDC', 'debit', '5100'],
  ['BLUEDART', 'debit', '5100'],
  ['INDIA POST', 'debit', '5100'],
  ['FACEBK', 'debit', '5300'],
  ['FACEBOOK', 'debit', '5300'],
  ['META PLATFORMS', 'debit', '5300'],
  ['GOOGLE ADS', 'debit', '5300'],
  ['GOOGLE INDIA', 'debit', '5300'],
  ['KSEB', 'debit', '5410'],
  ['KERALA STATE ELECTRICITY', 'debit', '5410'],
  ['SALARY', 'debit', '5500'],
  ['AMAZON WEB SERVICES', 'debit', '5610'],
  ['HOSTINGER', 'debit', '5610'],
  ['ZOHO', 'debit', '5610'],
  ['GOOGLE WORKSPACE', 'debit', '5610'],
  ['JIO', 'debit', '5620'],
  ['AIRTEL', 'debit', '5620'],
  ['BSNL', 'debit', '5620'],
  ['CHRG', 'debit', '5800'],
  ['CHARGES', 'debit', '5800'],
  ['SMS CHG', 'debit', '5800'],
  ['ANNUAL FEE', 'debit', '5800'],
  ['INT PD', 'credit', '4210'],
  ['INTEREST', 'credit', '4210'],
  ['GSTN', 'debit', '2100'],
  ['GST PMT', 'debit', '2100'],
  ['CBDT', 'debit', '2110'],
  ['FSSAI', 'debit', '5730'],
  ['ATM WDL', 'debit', '1000'],
  ['ATW', 'debit', '1000'], // HDFC ATM withdrawal
  ['REV ATW', 'credit', '1000'],
  ['INSTAALERTCHG', 'debit', '5800'],
  ['PRORATA FEE', 'debit', '5800'],
  ['CASH WDL', 'debit', '1000'],
  ['CASH DEP', 'credit', '1000'],
];

/** Adds the built-in rules once (and any added to the list later). */
export function ensureBuiltinRules(db: Db) {
  const ins = db.prepare(
    `INSERT OR IGNORE INTO acc_rules (pattern, direction, account_id, origin, created_at)
     SELECT ?, ?, id, 'builtin', ? FROM acc_accounts WHERE code = ?`,
  );
  const at = now();
  for (const [p, d, code] of BUILTIN) ins.run(normText(p).trim(), d, at, code);
}

/**
 * The other party in an Indian bank narration: "UPI-RAHUL MENON-rahul@okaxis-..." → "RAHUL MENON",
 * "NEFT DR-HDFC0001-ABC SPICES-..." → "ABC SPICES", "POS 4160XXXX1234 AMAZON WEB SERVICES" → "AMAZON WEB SERVICES".
 */
export function counterparty(desc: string): string {
  const d = desc.toUpperCase().trim();
  const parts = d.split(/[-/*]/).map((p) => p.trim()).filter(Boolean);
  const isNoise = (p: string) =>
    /^(UPI|NEFT|RTGS|IMPS|ACH|NACH|ECS|MMT|DR|CR|P2A|P2M|INB|TO TRANSFER|BY TRANSFER|TRANSFER)$/.test(p) ||
    /@/.test(p) || /^[A-Z]{4}0[A-Z0-9]{2,6}$/.test(p) || /\d{5,}/.test(p) || p.length < 3;
  if (/^(UPI|NEFT|RTGS|IMPS|ACH|NACH|ECS|MMT|TO TRANSFER|BY TRANSFER)/.test(d)) {
    const name = parts.find((p, i) => i > 0 && !isNoise(p));
    if (name) return normText(name).trim();
  }
  const pos = d.match(/^POS\s+\S+\s+(.+)$/);
  if (pos) return normText(pos[1]).trim().split(' ').slice(0, 4).join(' ');
  return normText(d).trim().split(' ').filter((w) => !/\d/.test(w)).slice(0, 3).join(' ');
}

interface RuleRow {
  id: number;
  pattern: string;
  direction: string;
  min_amount: number | null;
  max_amount: number | null;
  account_id: number;
  party_id: number | null;
  origin: string;
}

export function loadRules(db: Db): RuleRow[] {
  const rows = db.prepare('SELECT id, pattern, direction, min_amount, max_amount, account_id, party_id, origin FROM acc_rules WHERE active = 1').all() as unknown as RuleRow[];
  return rows.sort((a, b) => Number(a.origin === 'builtin') - Number(b.origin === 'builtin') || b.pattern.length - a.pattern.length);
}

function findRule(rules: RuleRow[], l: Pick<BankLine, 'description' | 'debit' | 'credit'>) {
  const text = normText(l.description);
  const amount = l.debit || l.credit;
  const dir = l.debit ? 'debit' : 'credit';
  return rules.find(
    (r) =>
      (r.direction === 'any' || r.direction === dir) &&
      (r.min_amount == null || amount >= r.min_amount) &&
      (r.max_amount == null || amount <= r.max_amount) &&
      text.includes(` ${r.pattern} `),
  );
}

/** The category the rules would give a line, without changing it. */
export const categoryFor = (rules: RuleRow[], l: Pick<BankLine, 'description' | 'debit' | 'credit'>) => findRule(rules, l)?.account_id ?? null;

/** Applies rules to uncategorised lines (or to the given lines that aren't posted). Returns how many changed. */
export function autoCategorize(db: Db, ids?: number[]): number {
  return transaction(db, () => {
    const rules = loadRules(db);
    const lines = (ids?.length
      ? db.prepare(`SELECT id, description, debit, credit, category_id FROM acc_bank_lines WHERE status IN ('new','categorized') AND id IN (${ids.map(() => '?').join(',')})`).all(...ids)
      : db.prepare("SELECT id, description, debit, credit, category_id FROM acc_bank_lines WHERE status = 'new'").all()) as unknown as BankLine[];
    const set = db.prepare("UPDATE acc_bank_lines SET category_id = ?, party_id = COALESCE(?, party_id), rule_id = ?, status = 'categorized' WHERE id = ?");
    const hit = db.prepare('UPDATE acc_rules SET hits = hits + 1 WHERE id = ?');
    let n = 0;
    for (const l of lines) {
      const r = findRule(rules, l);
      if (!r || r.account_id === l.category_id) continue;
      set.run(r.account_id, r.party_id, r.id, l.id);
      hit.run(r.id);
      n++;
    }
    return n;
  });
}

/**
 * Sets the category of lines by hand. With `learn`, remembers each line's counterparty as a rule and
 * re-applies it to similar unposted lines (except ones the owner set by hand).
 */
export function setCategory(db: Db, ids: number[], accountId: number, learn: boolean, actor: string) {
  return transaction(db, () => {
    const acc = db.prepare('SELECT id, archived FROM acc_accounts WHERE id = ?').get(accountId) as { id: number; archived: number } | undefined;
    if (!acc || acc.archived) throw new HttpError(400, 'Pick an active account');
    const lines = db
      .prepare(`SELECT id, description, debit, credit, status FROM acc_bank_lines WHERE id IN (${ids.map(() => '?').join(',')})`)
      .all(...ids) as unknown as BankLine[];
    const posted = lines.filter((l) => l.status === 'posted').length;
    const editable = lines.filter((l) => l.status !== 'posted');
    const set = db.prepare("UPDATE acc_bank_lines SET category_id = ?, rule_id = NULL, status = 'categorized' WHERE id = ?");
    for (const l of editable) set.run(accountId, l.id);
    let learned = 0;
    let similar = 0;
    if (learn) {
      const upsert = db.prepare(
        `INSERT INTO acc_rules (pattern, direction, account_id, origin, created_at) VALUES (?, ?, ?, 'learned', ?)
         ON CONFLICT(pattern, direction) DO UPDATE SET account_id = excluded.account_id, active = 1,
           origin = CASE WHEN acc_rules.origin = 'builtin' THEN 'learned' ELSE acc_rules.origin END`,
      );
      const keys = new Set<string>();
      for (const l of editable) {
        const p = counterparty(l.description);
        if (p.length < 3) continue;
        const key = `${p}|${l.debit ? 'debit' : 'credit'}`;
        if (keys.has(key)) continue;
        keys.add(key);
        upsert.run(p, l.debit ? 'debit' : 'credit', accountId, now());
        learned++;
      }
      // Re-apply to lines that a rule (not the owner) categorised, plus uncategorised ones.
      const others = (db.prepare("SELECT id FROM acc_bank_lines WHERE status = 'new' OR (status = 'categorized' AND rule_id IS NOT NULL)").all() as { id: number }[]).map((r) => r.id);
      if (others.length) similar = autoCategorize(db, others);
    }
    audit(db, actor, 'categorize', 'bank_lines', null, { ids: editable.map((l) => l.id), account_id: accountId, learn, learned });
    return { updated: editable.length, skipped_posted: posted, rules_learned: learned, similar_updated: similar };
  });
}

export function ignoreLines(db: Db, ids: number[], ignore: boolean, actor: string) {
  return transaction(db, () => {
    const q = ignore
      ? "UPDATE acc_bank_lines SET status = 'ignored' WHERE status IN ('new','categorized') AND id = ?"
      : "UPDATE acc_bank_lines SET status = CASE WHEN category_id IS NULL THEN 'new' ELSE 'categorized' END WHERE status = 'ignored' AND id = ?";
    const st = db.prepare(q);
    let n = 0;
    for (const id of ids) n += Number(st.run(id).changes);
    audit(db, actor, ignore ? 'ignore' : 'unignore', 'bank_lines', null, { ids });
    return { updated: n };
  });
}

/** Posts categorised lines to the ledger. Lines that fail (e.g. locked period) are reported, not thrown. */
export function postLines(db: Db, ids: number[], actor: string) {
  const rows = db
    .prepare(
      `SELECT l.id, l.date, l.description, l.debit, l.credit, l.category_id, l.party_id, l.status, b.account_id AS bank_account
       FROM acc_bank_lines l JOIN acc_bank_accounts b ON b.id = l.bank_account_id WHERE l.id IN (${ids.map(() => '?').join(',')})`,
    )
    .all(...ids) as unknown as (BankLine & { bank_account: number })[];
  const errors: { id: number; error: string }[] = [];
  let posted = 0;
  for (const l of rows) {
    if (l.status !== 'categorized' || !l.category_id) continue;
    try {
      transaction(db, () => {
        const amount = l.debit || l.credit;
        const [dr, cr] = l.debit ? [l.category_id!, l.bank_account] : [l.bank_account, l.category_id!];
        const j = postJournal(
          db,
          { date: l.date, narration: l.description.slice(0, 300), lines: [
            { account_id: dr, debit: amount, credit: 0, party_id: l.party_id },
            { account_id: cr, debit: 0, credit: amount, party_id: l.party_id },
          ] },
          actor,
          { source: 'bank', source_ref: `line:${l.id}` },
        );
        db.prepare("UPDATE acc_bank_lines SET status = 'posted', journal_id = ? WHERE id = ?").run(j.id, l.id);
        const bankLedgerLine = j.lines.find((x) => x.account_id === l.bank_account)!;
        db.prepare("INSERT INTO acc_recon (bank_line_id, ledger_line_id, method, matched_at) VALUES (?, ?, 'posted', ?)").run(l.id, bankLedgerLine.id, new Date().toISOString());
      });
      posted++;
    } catch (e) {
      errors.push({ id: l.id, error: (e as Error).message });
    }
  }
  return { posted, errors };
}

/** Reverses a posted line's journal and puts the line back to categorised so it can be corrected. */
export function unpostLine(db: Db, id: number, actor: string) {
  return transaction(db, () => {
    const l = db.prepare('SELECT journal_id, status FROM acc_bank_lines WHERE id = ?').get(id) as { journal_id: number | null; status: string } | undefined;
    if (!l || l.status !== 'posted' || !l.journal_id) throw new HttpError(409, 'That line is not posted');
    // Reverse on the original date so reports stay right; if that period is locked, reverse today.
    const j = getJournal(db, l.journal_id);
    const lock = lockDate(db);
    reverseJournal(db, l.journal_id, actor, lock && j.date <= lock ? new Date().toISOString().slice(0, 10) : undefined, 'bank line corrected');
    db.prepare("UPDATE acc_bank_lines SET status = 'categorized', journal_id = NULL WHERE id = ?").run(id);
    db.prepare('DELETE FROM acc_recon WHERE bank_line_id = ?').run(id);
  });
}

// ---------- rules CRUD ----------

export function listRules(db: Db): Rule[] {
  return db
    .prepare(
      `SELECT r.id, r.pattern, r.direction, r.min_amount, r.max_amount, r.account_id, a.code AS account_code, a.name AS account_name,
              r.origin, r.active, r.hits FROM acc_rules r JOIN acc_accounts a ON a.id = r.account_id
       ORDER BY r.origin = 'builtin', r.pattern`,
    )
    .all()
    .map((r) => ({ ...(r as unknown as Rule), active: !!(r as { active: number }).active }));
}

export function saveRule(
  db: Db,
  input: { id?: number; pattern: string; direction: 'any' | 'debit' | 'credit'; account_id: number; min_amount?: number | null; max_amount?: number | null; active?: boolean },
  actor: string,
) {
  const pattern = normText(input.pattern).trim();
  if (pattern.length < 2) throw new HttpError(400, 'Pattern is too short');
  return transaction(db, () => {
    if (input.id) {
      db.prepare('UPDATE acc_rules SET pattern = ?, direction = ?, account_id = ?, min_amount = ?, max_amount = ?, active = ? WHERE id = ?')
        .run(pattern, input.direction, input.account_id, input.min_amount ?? null, input.max_amount ?? null, input.active === false ? 0 : 1, input.id);
    } else {
      db.prepare(
        `INSERT INTO acc_rules (pattern, direction, account_id, min_amount, max_amount, origin, created_at) VALUES (?, ?, ?, ?, ?, 'manual', ?)
         ON CONFLICT(pattern, direction) DO UPDATE SET account_id = excluded.account_id, min_amount = excluded.min_amount, max_amount = excluded.max_amount, active = 1, origin = 'manual'`,
      ).run(pattern, input.direction, input.account_id, input.min_amount ?? null, input.max_amount ?? null, now());
    }
    audit(db, actor, input.id ? 'update' : 'create', 'rule', input.id ?? null, { ...input, pattern });
  });
}
