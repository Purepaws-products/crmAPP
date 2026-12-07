// Fixed asset register and depreciation.
//  WDV (Income-tax Act style): opening book value × rate; half rate in the year it's put to use if that's
//  under 180 days before 31 March. SLM: (cost − salvage) ÷ life, same half-year rule. Never below salvage.
//  Depreciation is posted per asset per financial year, dated 31 March: Dr Depreciation / Cr Accumulated depreciation.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { accountByKey, audit, postJournal } from './accounts.ts';
import { financialYear, type Asset, type AssetInput, type DepreciationLine } from '../shared/accounts.ts';

const ASSET_SQL = `SELECT a.id, a.name, a.account_id, acc.name AS account_name, a.purchase_date, a.put_to_use, a.cost, a.salvage, a.method, a.rate,
  a.disposed_on, a.notes, (SELECT COALESCE(SUM(amount), 0) FROM acc_depreciation d WHERE d.asset_id = a.id) AS accumulated
  FROM acc_assets a JOIN acc_accounts acc ON acc.id = a.account_id`;

export function listAssets(db: Db): Asset[] {
  return (db.prepare(`${ASSET_SQL} ORDER BY a.purchase_date`).all() as unknown as Omit<Asset, 'book_value'>[]).map((a) => ({ ...a, book_value: a.cost - a.accumulated }));
}

export function createAsset(db: Db, input: AssetInput, actor: string): Asset {
  if (input.cost <= 0) throw new HttpError(400, 'Cost must be more than zero');
  if (input.rate <= 0) throw new HttpError(400, input.method === 'wdv' ? 'Enter the depreciation rate' : 'Enter the useful life in years');
  return transaction(db, () => {
    const acc = db.prepare('SELECT subtype FROM acc_accounts WHERE id = ?').get(input.account_id) as { subtype: string } | undefined;
    if (acc?.subtype !== 'fixed_asset') throw new HttpError(400, 'Pick a fixed asset account (15xx)');
    let journalId: number | null = null;
    if (input.paid_from_id) {
      journalId = postJournal(db, { date: input.purchase_date, narration: `Asset purchase: ${input.name}`, lines: [
        { account_id: input.account_id, debit: input.cost, credit: 0 },
        { account_id: input.paid_from_id, debit: 0, credit: input.cost },
      ] }, actor, { source: 'asset' }).id;
    }
    const id = Number(db.prepare('INSERT INTO acc_assets (name, account_id, purchase_date, put_to_use, cost, salvage, method, rate, journal_id, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.name, input.account_id, input.purchase_date, input.put_to_use || input.purchase_date, input.cost, input.salvage ?? 0, input.method, input.rate, journalId, input.notes ?? null, new Date().toISOString()).lastInsertRowid);
    audit(db, actor, 'create', 'asset', id, input);
    return listAssets(db).find((a) => a.id === id)!;
  });
}

/** What depreciation each asset gets for the financial year starting `fyStart`. */
export function depreciationSchedule(db: Db, fyStart: string): DepreciationLine[] {
  const fy = financialYear(fyStart);
  const out: DepreciationLine[] = [];
  for (const a of listAssets(db)) {
    if (a.put_to_use > fy.to || (a.disposed_on && a.disposed_on < fy.from)) continue;
    const posted = db.prepare('SELECT amount FROM acc_depreciation WHERE asset_id = ? AND fy_start = ?').get(a.id, fy.from) as { amount: number } | undefined;
    const prior = (db.prepare('SELECT COALESCE(SUM(amount), 0) AS s FROM acc_depreciation WHERE asset_id = ? AND fy_start < ?').get(a.id, fy.from) as { s: number }).s;
    const opening = a.cost - prior;
    const daysUsed = (Date.parse(fy.to) - Date.parse(a.put_to_use)) / 86_400_000 + 1;
    const half = a.put_to_use >= fy.from && daysUsed < 180;
    let amount = a.method === 'wdv' ? (opening * a.rate) / 100 : (a.cost - a.salvage) / a.rate;
    if (half) amount /= 2;
    amount = Math.max(0, Math.min(Math.round(amount), opening - a.salvage));
    out.push({ asset_id: a.id, name: a.name, opening, amount: posted?.amount ?? amount, half_year: half, posted: !!posted });
  }
  return out;
}

/** Posts the year's depreciation for assets not yet done. Returns how many were posted. */
export function postDepreciation(db: Db, fyStart: string, actor: string): number {
  const fy = financialYear(fyStart);
  return transaction(db, () => {
    const dep = accountByKey(db, 'depreciation').id;
    const acc = accountByKey(db, 'accum_depreciation').id;
    let n = 0;
    for (const l of depreciationSchedule(db, fy.from)) {
      if (l.posted || l.amount <= 0) continue;
      const j = postJournal(db, { date: fy.to, narration: `Depreciation ${fy.label}: ${l.name}${l.half_year ? ' (half year)' : ''}`, lines: [
        { account_id: dep, debit: l.amount, credit: 0 },
        { account_id: acc, debit: 0, credit: l.amount },
      ] }, actor, { source: 'depreciation', source_ref: `asset:${l.asset_id}:${fy.from}` });
      db.prepare('INSERT INTO acc_depreciation (asset_id, fy_start, amount, journal_id) VALUES (?, ?, ?, ?)').run(l.asset_id, fy.from, l.amount, j.id);
      n++;
    }
    return n;
  });
}
