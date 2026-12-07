// Parties, sales invoices (bills of supply), supplier bills, payments and ageing.
//  Invoice: Dr Accounts receivable / Cr sales (per line). No GST is charged (composition scheme).
//  Bill:    Dr expense or asset (per line, GST included as cost) / Cr Accounts payable.
//  Receipt: Dr bank (net) + Dr TDS receivable / Cr receivable.  Payment: Dr payable / Cr bank (net) + Cr TDS payable.
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { accountByKey, audit, postJournal, reverseJournal } from './accounts.ts';
import type { AgeingRow, Doc, DocInput, DocLine, Party, PartyInput, Payment, PaymentInput } from '../shared/accounts.ts';

const now = () => new Date().toISOString();
const addDays = (d: string, n: number) => {
  const x = new Date(`${d}T00:00:00Z`);
  x.setUTCDate(x.getUTCDate() + n);
  return x.toISOString().slice(0, 10);
};

// ---------- parties ----------

const PARTY_SQL = `SELECT p.*,
  (SELECT COALESCE(SUM(d.total), 0) - COALESCE(SUM((SELECT COALESCE(SUM(amount), 0) FROM acc_payments x WHERE x.doc_id = d.id AND x.void_journal_id IS NULL)), 0)
     FROM acc_docs d WHERE d.party_id = p.id AND d.kind = 'invoice' AND d.status = 'posted') AS receivable,
  (SELECT COALESCE(SUM(d.total), 0) - COALESCE(SUM((SELECT COALESCE(SUM(amount), 0) FROM acc_payments x WHERE x.doc_id = d.id AND x.void_journal_id IS NULL)), 0)
     FROM acc_docs d WHERE d.party_id = p.id AND d.kind = 'bill' AND d.status = 'posted') AS payable
  FROM acc_parties p`;

export const listParties = (db: Db) => db.prepare(`${PARTY_SQL} ORDER BY p.name`).all() as unknown as Party[];

export function getParty(db: Db, id: number): Party {
  const p = db.prepare(`${PARTY_SQL} WHERE p.id = ?`).get(id) as unknown as Party | undefined;
  if (!p) throw new HttpError(404, 'Party not found');
  return p;
}

const PARTY_COLS = ['kind', 'name', 'gstin', 'pan', 'phone', 'email', 'state_code', 'tds_section', 'notes'] as const;

export function saveParty(db: Db, input: PartyInput, actor: string, id?: number): Party {
  return transaction(db, () => {
    const vals = PARTY_COLS.map((c) => input[c] ?? null);
    let pid = id;
    if (id) {
      getParty(db, id);
      db.prepare(`UPDATE acc_parties SET ${PARTY_COLS.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`).run(...vals, id);
    } else {
      const state = input.state_code ?? (input.gstin ? input.gstin.slice(0, 2) : null);
      vals[PARTY_COLS.indexOf('state_code')] = state;
      pid = Number(db.prepare(`INSERT INTO acc_parties (${PARTY_COLS.join(', ')}, created_at) VALUES (${PARTY_COLS.map(() => '?').join(', ')}, ?)`).run(...vals, now()).lastInsertRowid);
    }
    audit(db, actor, id ? 'update' : 'create', 'party', pid!, input);
    return getParty(db, pid!);
  });
}

/** Finds a party by exact name (case-insensitive) or creates it. Used by auto-posting. */
export function partyByName(db: Db, name: string, kind: Party['kind'], extra: Partial<PartyInput> = {}, actor = 'system'): number {
  const r = db.prepare('SELECT id FROM acc_parties WHERE lower(name) = lower(?)').get(name.trim()) as { id: number } | undefined;
  if (r) return r.id;
  return saveParty(db, { kind, name: name.trim(), gstin: null, pan: null, phone: null, email: null, state_code: null, tds_section: null, notes: null, ...extra }, actor).id;
}

// ---------- documents ----------

const DOC_SQL = `SELECT d.id, d.kind, d.number, d.party_id, p.name AS party_name, d.date, d.due_date, d.status, d.total, d.tax_total,
  d.notes, d.source, d.journal_id,
  (SELECT COALESCE(SUM(amount), 0) FROM acc_payments x WHERE x.doc_id = d.id AND x.void_journal_id IS NULL) AS paid
  FROM acc_docs d JOIN acc_parties p ON p.id = d.party_id`;
const withOutstanding = (d: Omit<Doc, 'outstanding'>): Doc => ({ ...d, outstanding: d.status === 'void' ? 0 : d.total - d.paid });

export function getDoc(db: Db, id: number): Doc {
  const d = db.prepare(`${DOC_SQL} WHERE d.id = ?`).get(id) as unknown as Omit<Doc, 'outstanding'> | undefined;
  if (!d) throw new HttpError(404, 'Document not found');
  const lines = db.prepare('SELECT id, description, hsn, qty, rate, taxable, gst_rate, tax, account_id FROM acc_doc_lines WHERE doc_id = ? ORDER BY id').all(id) as unknown as DocLine[];
  const payments = (db.prepare('SELECT id, doc_id, date, amount, tds, tds_section, account_id, reference, journal_id, void_journal_id FROM acc_payments WHERE doc_id = ? ORDER BY date, id').all(id) as Record<string, unknown>[])
    .map(({ void_journal_id, ...p }) => ({ ...(p as unknown as Payment), void: void_journal_id != null }));
  return { ...withOutstanding(d), lines, payments };
}

export interface DocFilter {
  kind?: 'invoice' | 'bill';
  party_id?: number;
  open?: boolean;
  from?: string | null;
  to?: string | null;
}

export function listDocs(db: Db, f: DocFilter = {}): Doc[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (f.kind) (where.push('d.kind = ?'), args.push(f.kind));
  if (f.party_id) (where.push('d.party_id = ?'), args.push(f.party_id));
  if (f.from) (where.push('d.date >= ?'), args.push(f.from));
  if (f.to) (where.push('d.date <= ?'), args.push(f.to));
  const rows = (db.prepare(`${DOC_SQL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY d.date DESC, d.id DESC LIMIT 1000`).all(...args) as unknown as Omit<Doc, 'outstanding'>[]).map(withOutstanding);
  return f.open ? rows.filter((d) => d.outstanding > 0) : rows;
}

function nextInvoiceNumber(db: Db, date: string) {
  const fyStart = Number(date.slice(5, 7)) >= 4 ? Number(date.slice(0, 4)) : Number(date.slice(0, 4)) - 1;
  const prefix = `BOS/${String(fyStart).slice(2)}-${String(fyStart + 1).slice(2)}/`;
  const last = db.prepare("SELECT number FROM acc_docs WHERE kind = 'invoice' AND number LIKE ? ORDER BY id DESC LIMIT 1").get(`${prefix}%`) as { number: string } | undefined;
  const n = last ? Number(last.number.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(n).padStart(4, '0')}`;
}

export function createDoc(db: Db, input: DocInput, actor: string, opts: { source?: string; source_ref?: string | null } = {}): Doc {
  if (!input.lines.length) throw new HttpError(400, 'Add at least one line');
  return transaction(db, () => {
    const party = getParty(db, input.party_id);
    const number = input.number?.trim() || (input.kind === 'invoice' ? nextInvoiceNumber(db, input.date) : null);
    if (!number) throw new HttpError(400, "Enter the supplier's bill number");
    if (db.prepare('SELECT 1 FROM acc_docs WHERE kind = ? AND party_id = ? AND number = ?').get(input.kind, party.id, number))
      throw new HttpError(409, `${input.kind === 'bill' ? 'Bill' : 'Invoice'} ${number} for ${party.name} already exists`);
    const lines = input.lines.map((l) => {
      const taxable = Math.round(l.qty * l.rate);
      const gst = input.kind === 'bill' ? l.gst_rate ?? 0 : 0; // bills of supply carry no tax
      return { ...l, taxable, gst_rate: gst, tax: Math.round((taxable * gst) / 100) };
    });
    const tax = lines.reduce((s, l) => s + l.tax, 0);
    const total = lines.reduce((s, l) => s + l.taxable + l.tax, 0);
    if (total <= 0) throw new HttpError(400, 'The total must be more than zero');
    const control = accountByKey(db, input.kind === 'invoice' ? 'receivable' : 'payable').id;
    const narration = `${input.kind === 'invoice' ? 'Invoice' : 'Bill'} ${number} · ${party.name}`;
    const jl = input.kind === 'invoice'
      ? [{ account_id: control, debit: total, credit: 0, party_id: party.id }, ...lines.map((l) => ({ account_id: l.account_id, debit: 0, credit: l.taxable, memo: l.description, party_id: party.id }))]
      : [...lines.map((l) => ({ account_id: l.account_id, debit: l.taxable + l.tax, credit: 0, memo: l.description, party_id: party.id })), { account_id: control, debit: 0, credit: total, party_id: party.id }];
    const j = postJournal(db, { date: input.date, narration, lines: jl }, actor, { source: opts.source ?? input.kind, source_ref: opts.source_ref ?? null });
    const due = input.due_date || addDays(input.date, input.kind === 'invoice' ? 15 : 30);
    const id = Number(
      db
        .prepare('INSERT INTO acc_docs (kind, number, party_id, date, due_date, total, tax_total, notes, source, source_ref, journal_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(input.kind, number, party.id, input.date, due, total, tax, input.notes ?? null, opts.source ?? 'manual', opts.source_ref ?? null, j.id, now()).lastInsertRowid,
    );
    const ins = db.prepare('INSERT INTO acc_doc_lines (doc_id, description, hsn, qty, rate, taxable, gst_rate, tax, account_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const l of lines) ins.run(id, l.description, l.hsn ?? null, l.qty, l.rate, l.taxable, l.gst_rate, l.tax, l.account_id);
    audit(db, actor, 'create', input.kind, id, { number, party_id: party.id, total });
    return getDoc(db, id);
  });
}

/** Voids a document: reverses its journal (and its payments' journals). */
export function voidDoc(db: Db, id: number, actor: string, reason?: string): Doc {
  return transaction(db, () => {
    const d = getDoc(db, id);
    if (d.status === 'void') throw new HttpError(409, 'Already void');
    for (const p of d.payments ?? []) if (!p.void) voidPayment(db, p.id, actor);
    const r = reverseJournal(db, d.journal_id!, actor, undefined, reason ?? 'document voided');
    db.prepare("UPDATE acc_docs SET status = 'void', void_journal_id = ? WHERE id = ?").run(r.id, id);
    audit(db, actor, 'void', d.kind, id, { reason });
    return getDoc(db, id);
  });
}

// ---------- payments ----------

export function addPayment(db: Db, docId: number, input: PaymentInput, actor: string): Doc {
  return transaction(db, () => {
    const d = getDoc(db, docId);
    if (d.status === 'void') throw new HttpError(409, 'That document is void');
    const tds = input.tds ?? 0;
    if (input.amount <= 0 || tds < 0 || tds >= input.amount) throw new HttpError(400, 'Check the amount and TDS');
    if (input.amount > d.outstanding) throw new HttpError(400, `Only ${d.outstanding / 100} is outstanding`);
    const acc = db.prepare('SELECT subtype FROM acc_accounts WHERE id = ?').get(input.account_id) as { subtype: string } | undefined;
    if (!acc || !['bank', 'cash', 'clearing'].includes(acc.subtype)) throw new HttpError(400, 'Pay from or into a bank, cash or gateway account');
    const net = input.amount - tds;
    const lines = d.kind === 'invoice'
      ? [
          { account_id: input.account_id, debit: net, credit: 0, party_id: d.party_id },
          ...(tds ? [{ account_id: accountByKey(db, 'tds_receivable').id, debit: tds, credit: 0, party_id: d.party_id, memo: `TDS ${input.tds_section ?? ''}`.trim() }] : []),
          { account_id: accountByKey(db, 'receivable').id, debit: 0, credit: input.amount, party_id: d.party_id },
        ]
      : [
          { account_id: accountByKey(db, 'payable').id, debit: input.amount, credit: 0, party_id: d.party_id },
          { account_id: input.account_id, debit: 0, credit: net, party_id: d.party_id },
          ...(tds ? [{ account_id: accountByKey(db, 'tds_payable').id, debit: 0, credit: tds, party_id: d.party_id, memo: `TDS ${input.tds_section ?? ''}`.trim() }] : []),
        ];
    const j = postJournal(db, { date: input.date, narration: `${d.kind === 'invoice' ? 'Receipt' : 'Payment'} · ${d.number} · ${d.party_name}${input.reference ? ` · ${input.reference}` : ''}`, lines }, actor, { source: 'payment', source_ref: `doc:${d.id}` });
    db.prepare('INSERT INTO acc_payments (doc_id, date, amount, tds, tds_section, account_id, reference, journal_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(docId, input.date, input.amount, tds, input.tds_section ?? null, input.account_id, input.reference ?? null, j.id, now());
    return getDoc(db, docId);
  });
}

export function voidPayment(db: Db, paymentId: number, actor: string) {
  transaction(db, () => {
    const p = db.prepare('SELECT journal_id, void_journal_id FROM acc_payments WHERE id = ?').get(paymentId) as { journal_id: number; void_journal_id: number | null } | undefined;
    if (!p) throw new HttpError(404, 'Payment not found');
    if (p.void_journal_id) throw new HttpError(409, 'Already void');
    const r = reverseJournal(db, p.journal_id, actor, undefined, 'payment voided');
    db.prepare('UPDATE acc_payments SET void_journal_id = ? WHERE id = ?').run(r.id, paymentId);
  });
}

// ---------- ageing ----------

export function ageing(db: Db, kind: 'invoice' | 'bill', asOf: string): AgeingRow[] {
  const map = new Map<number, AgeingRow>();
  for (const d of listDocs(db, { kind, to: asOf, open: true })) {
    const overdue = Math.floor((Date.parse(asOf) - Date.parse(d.due_date)) / 86_400_000);
    const b = overdue <= 0 ? 0 : overdue <= 30 ? 1 : overdue <= 60 ? 2 : overdue <= 90 ? 3 : 4;
    if (!map.has(d.party_id)) map.set(d.party_id, { party_id: d.party_id, party_name: d.party_name, buckets: [0, 0, 0, 0, 0], total: 0 });
    const r = map.get(d.party_id)!;
    r.buckets[b] += d.outstanding;
    r.total += d.outstanding;
  }
  return [...map.values()].sort((a, b) => b.total - a.total);
}
