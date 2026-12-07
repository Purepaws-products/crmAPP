// Exports: any report as XLSX or PDF, and the year-end packet for the CA (one ZIP with a workbook of
// every schedule, PDFs of the main statements, original bank statements and receipts).
import fs from 'node:fs';
import path from 'node:path';
import type { Db } from './db.ts';
import { HttpError } from './http.ts';
import { listJournals, trialBalance, verifyAudit } from './accounts.ts';
import { balanceSheet, cashFlow, profitAndLoss } from './acc-reports.ts';
import { ageing, listDocs } from './acc-docs.ts';
import { listExpenses } from './acc-expenses.ts';
import { depreciationSchedule, listAssets } from './acc-assets.ts';
import { gstr4, tdsSummary } from './acc-tax.ts';
import { listBankAccounts, statementsDir } from './acc-bank.ts';
import { reconSummary } from './acc-recon.ts';
import { pdfTable, xlsx, zip, type Cell, type Sheet } from './file-writers.ts';
import { AGE_BUCKETS, financialYear, type Grain, type Report } from '../shared/accounts.ts';

const rs = (p: number) => Math.round(p) / 100; // paise → rupees (number, for spreadsheets)
const money = (p: number) => ({ v: rs(p), money: true });
const fmt = (p: number) => (p === 0 ? '-' : (p < 0 ? `(${(-p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })})` : (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })));
const PREP_NOTE = 'Preparation figures from the books for review by the CA. Not a filed return.';

export function reportSheet(r: Report, name = r.title): Sheet {
  const multi = r.columns.length > 1 && r.title !== 'Balance sheet';
  const rows: Cell[][] = [
    [{ v: r.title, bold: true }],
    [r.subtitle],
    [],
    [{ v: 'Account', bold: true }, ...r.columns.map((c) => ({ v: c.label, bold: true })), ...(multi ? [{ v: 'Total', bold: true }] : [])],
  ];
  for (const row of r.rows) {
    if (row.kind === 'heading') rows.push([{ v: row.label, bold: true }]);
    else {
      const b = row.kind !== 'account';
      rows.push([{ v: row.kind === 'account' ? `   ${row.label}` : row.label, bold: b }, ...row.values.map((v) => ({ v: rs(v), money: true, bold: b })), ...(multi ? [{ v: rs(row.total), money: true, bold: b }] : [])]);
    }
  }
  rows.push([], ...r.checks.map((c) => [c.message]));
  return { name, rows, widths: [42, ...r.columns.map(() => 15), 15] };
}

export function reportPdf(r: Report): Buffer {
  const multi = r.columns.length > 1 && r.title !== 'Balance sheet';
  const head = ['', ...r.columns.map((c) => c.label), ...(multi ? ['Total'] : [])];
  const n = head.length;
  const first = n > 8 ? 0.2 : n > 4 ? 0.3 : 0.5;
  return pdfTable({
    title: `${r.title} · Kochin Jerky`,
    subtitle: `${r.subtitle} · amounts in Rs.`,
    head,
    widths: [first, ...Array(n - 1).fill((1 - first) / (n - 1))],
    rows: r.rows.map((row) =>
      row.kind === 'heading'
        ? { cells: [row.label], heading: true }
        : { cells: [row.kind === 'account' ? `   ${row.label}` : row.label, ...row.values.map(fmt), ...(multi ? [fmt(row.total)] : [])], bold: row.kind !== 'account' },
    ),
    footer: r.checks.map((c) => c.message).join(' · '),
  });
}

export function tbReport(db: Db, to: string, from: string | null = null): Report {
  const rows = trialBalance(db, to, from);
  const dr = rows.reduce((s, r) => s + Math.max(r.balance, 0), 0);
  const cr = rows.reduce((s, r) => s + Math.max(-r.balance, 0), 0);
  return {
    title: 'Trial balance',
    subtitle: `${from ? `${from} to ` : 'As on '}${to}`,
    columns: [{ key: 'dr', label: 'Debit', from: to, to }, { key: 'cr', label: 'Credit', from: to, to }],
    rows: [
      ...rows.filter((r) => r.balance).map((r) => ({ kind: 'account' as const, label: `${r.code} ${r.name}`, values: [Math.max(r.balance, 0), Math.max(-r.balance, 0)], total: 0 })),
      { kind: 'total', label: 'Total', values: [dr, cr], total: 0 },
    ],
    checks: [{ ok: dr === cr, message: dr === cr ? 'Debits equal credits' : 'Debits and credits differ' }],
  };
}

export function buildReport(db: Db, kind: string, from: string, to: string, grain: Grain): Report {
  if (kind === 'pl') return profitAndLoss(db, from, to, grain);
  if (kind === 'bs') return balanceSheet(db, to, grain, from);
  if (kind === 'cf') return cashFlow(db, from, to, grain);
  if (kind === 'tb') return tbReport(db, to);
  throw new HttpError(400, 'Unknown report');
}

// ---------- CA year-end packet ----------

const table = (name: string, head: string[], rows: Cell[][], widths?: number[]): Sheet => ({
  name,
  rows: [head.map((h) => ({ v: h, bold: true })), ...rows],
  widths: widths ?? head.map((h, i) => (i === 0 ? 28 : Math.max(12, h.length + 2))),
});

export function caPacket(db: Db, uploadsDir: string | null, fyDate: string): { name: string; data: Buffer } {
  const fy = financialYear(fyDate);
  const pl = profitAndLoss(db, fy.from, fy.to, 'month');
  const plTotal = profitAndLoss(db, fy.from, fy.to, 'total');
  const bs = balanceSheet(db, fy.to);
  const cf = cashFlow(db, fy.from, fy.to, 'quarter');
  const tb = tbReport(db, fy.to);
  const g = gstr4(db, fy.from);
  const t = tdsSummary(db, fy.from);
  const journals = listJournals(db, { from: fy.from, to: fy.to, limit: 1_000_000 }).journals.reverse();

  const sheets: Sheet[] = [
    table('Read me', ['Kochin Jerky: year-end packet', ''], [
      ['Financial year', fy.label], ['Period', `${fy.from} to ${fy.to}`], ['GST scheme', `Composition, ${g.quarters[0]?.rate ?? 1}% of turnover`],
      ['Audit trail intact', verifyAudit(db) ? 'Yes' : 'NO: check with the owner'], ['Generated', new Date().toISOString()], [], [PREP_NOTE],
      ['Sheets', 'Trial balance, P&L (monthly and total), Balance sheet, Cash flow, General ledger, Invoices, Bills, Ageing, Expenses, Fixed assets, Depreciation, GST CMP-08, GSTR-4 inward, HSN, TDS, Bank reconciliation'],
    ], [30, 90]),
    reportSheet(tb),
    reportSheet(plTotal, 'P&L'),
    reportSheet(pl, 'P&L monthly'),
    reportSheet(bs),
    reportSheet(cf),
    table('General ledger', ['Journal', 'Date', 'Narration', 'Source', 'Account', 'Memo', 'Debit', 'Credit'],
      journals.flatMap((j) => j.lines.map((l) => [j.id, j.date, j.narration, j.source, `${l.account_code} ${l.account_name}`, l.memo ?? '', money(l.debit), money(l.credit)])), [9, 11, 50, 10, 34, 24, 14, 14]),
    ...(['invoice', 'bill'] as const).map((k) =>
      table(k === 'invoice' ? 'Invoices' : 'Bills', ['Number', 'Date', 'Party', 'Due', 'Status', 'Total', 'GST', 'Paid', 'Outstanding'],
        listDocs(db, { kind: k, from: fy.from, to: fy.to }).reverse().map((d) => [d.number, d.date, d.party_name, d.due_date, d.status, money(d.total), money(d.tax_total), money(d.paid), money(d.outstanding)])),
    ),
    ...(['invoice', 'bill'] as const).map((k) =>
      table(k === 'invoice' ? 'Debtors ageing' : 'Creditors ageing', ['Party', ...AGE_BUCKETS, 'Total'], ageing(db, k, fy.to).map((r) => [r.party_name, ...r.buckets.map(money), money(r.total)])),
    ),
    table('Expenses', ['Date', 'Description', 'Category', 'Paid from', 'Vendor', 'Amount', 'GST in it', 'Receipts', 'Void'],
      listExpenses(db, fy.from, fy.to).reverse().map((e) => [e.date, e.description, e.account_name, e.paid_from_name, e.party_name ?? '', money(e.amount), money(e.tax), e.attachments.length, e.void ? 'void' : ''])),
    table('Fixed assets', ['Asset', 'Block', 'Bought', 'In use from', 'Method', 'Rate / life', 'Cost', 'Depreciated', 'Book value'],
      listAssets(db).map((a) => [a.name, a.account_name, a.purchase_date, a.put_to_use, a.method.toUpperCase(), a.rate, money(a.cost), money(a.accumulated), money(a.book_value)])),
    table('Depreciation', ['Asset', 'Opening WDV', 'Depreciation', 'Half year', 'Posted'],
      depreciationSchedule(db, fy.from).map((d) => [d.name, money(d.opening), money(d.amount), d.half_year ? 'yes' : '', d.posted ? 'yes' : 'NO'])),
    table('GST CMP-08', ['Quarter', 'From', 'To', 'Turnover', 'Rate %', 'CGST', 'SGST', 'Total', 'Due', 'Booked', 'Out-of-state orders'],
      [...g.quarters.map((q) => [q.label, q.from, q.to, money(q.turnover), q.rate, money(q.cgst), money(q.sgst), money(q.total), q.due, q.booked ? 'yes' : 'no', q.out_of_state.count]), [], ...g.warnings.map((w) => [w]), [PREP_NOTE]]),
    table('GSTR-4 inward', ['Supplier', 'GSTIN', 'Inter-state', 'Bills', 'Taxable value', 'IGST', 'CGST', 'SGST'],
      [...g.inward_registered.map((s) => [s.name, s.gstin, s.inter_state ? 'yes' : 'no', s.bills, money(s.taxable), money(s.igst), money(s.cgst), money(s.sgst)]),
        ['Unregistered suppliers', '', '', g.inward_unregistered.bills, money(g.inward_unregistered.taxable), '', '', ''], [], [PREP_NOTE]]),
    table('HSN', ['Side', 'HSN', 'Description', 'Qty', 'Value', 'Tax'],
      [...g.hsn_outward.map((h) => ['Sales', h.hsn, h.description, h.qty, money(h.taxable), money(h.tax)]), ...g.hsn_inward.map((h) => ['Purchases', h.hsn, h.description, h.qty, money(h.taxable), money(h.tax)])]),
    table('TDS deducted', ['Month', 'Section', 'Payments', 'Amount paid', 'TDS', 'Deposit by'], [...t.deducted.map((d) => [d.month, d.section, d.payments, money(d.paid), money(d.tds), d.due]), [], ['Deposited in year', '', '', '', money(t.deposited)], ['Balance payable', '', '', '', money(t.payable_balance)], ...t.warnings.map((w) => [w])]),
    table('TDS deductees', ['Party', 'PAN', 'Section', 'Date', 'Quarter', 'Paid', 'TDS'], t.deductees.map((d) => [d.party, d.pan ?? 'MISSING', d.section, d.date, d.quarter, money(d.paid), money(d.tds)])),
    table('TDS received', ['Customer', 'PAN', 'Section', 'Quarter', 'Amount', 'TDS'], t.received.map((d) => [d.party, d.pan ?? '', d.section, d.quarter, money(d.amount), money(d.tds)])),
    table('Bank reconciliation', ['Bank', 'Statement balance', 'In statement, not in books', 'In books, not on statement', 'Books balance', 'Unexplained'],
      listBankAccounts(db).map((b) => {
        const s = reconSummary(db, b.id, fy.to);
        return [b.name, s.statement_balance == null ? 'no statement' : money(s.statement_balance), `${s.bank_only.count} lines, ${rs(s.bank_only.net)}`, `${s.books_only.length} entries, ${rs(s.books_only_net)}`, money(s.books_balance), s.unexplained == null ? '' : money(s.unexplained)];
      })),
  ];

  const folder = `Kochin Jerky ${fy.label}`;
  const files: { name: string; data: Buffer | string }[] = [
    { name: `${folder}/Books ${fy.label}.xlsx`, data: xlsx(sheets) },
    { name: `${folder}/Trial balance.pdf`, data: reportPdf(tb) },
    { name: `${folder}/Profit and loss.pdf`, data: reportPdf(plTotal) },
    { name: `${folder}/Profit and loss by month.pdf`, data: reportPdf(pl) },
    { name: `${folder}/Balance sheet.pdf`, data: reportPdf(bs) },
    { name: `${folder}/Cash flow.pdf`, data: reportPdf(cf) },
    { name: `${folder}/README.txt`, data: `Year-end packet for ${fy.label} (${fy.from} to ${fy.to}).\r\n\r\n${PREP_NOTE}\r\n\r\nBooks ${fy.label}.xlsx holds every schedule. The PDFs are the main statements.\r\nbank-statements/ holds the original statement files as imported. receipts/ holds the bills and receipts attached in the app.\r\n` },
  ];
  if (uploadsDir) {
    const stmts = db.prepare('SELECT s.stored_name, s.original_name, s.id, b.name AS bank FROM acc_statements s JOIN acc_bank_accounts ba ON ba.id = s.bank_account_id JOIN acc_accounts b ON b.id = ba.account_id WHERE s.period_to >= ? AND s.period_from <= ?').all(fy.from, fy.to) as { stored_name: string; original_name: string | null; id: number; bank: string }[];
    for (const s of stmts) {
      const p = path.join(statementsDir(uploadsDir), s.stored_name);
      if (fs.existsSync(p)) files.push({ name: `${folder}/bank-statements/${s.bank}/${s.id}-${s.original_name ?? s.stored_name}`, data: fs.readFileSync(p) });
    }
    const att = db.prepare(`SELECT a.id, a.stored_name, a.original_name, a.entity, a.entity_id FROM acc_attachments a
      LEFT JOIN acc_expenses e ON a.entity = 'expense' AND e.id = a.entity_id LEFT JOIN acc_docs d ON a.entity = 'doc' AND d.id = a.entity_id
      WHERE COALESCE(e.date, d.date) >= ? AND COALESCE(e.date, d.date) <= ?`).all(fy.from, fy.to) as { id: number; stored_name: string; original_name: string | null; entity: string; entity_id: number }[];
    for (const a of att) {
      const p = path.join(uploadsDir, 'receipts', a.stored_name);
      if (fs.existsSync(p)) files.push({ name: `${folder}/receipts/${a.entity}-${a.entity_id}-${a.original_name ?? a.stored_name}`, data: fs.readFileSync(p) });
    }
  }
  return { name: `${folder}.zip`, data: zip(files) };
}
