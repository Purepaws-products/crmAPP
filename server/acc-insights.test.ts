// Synthetic sample data only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './db.ts';
import { accountByKey, ensureChart, postJournal, setOpeningBalances } from './accounts.ts';
import { createBankAccount, ingestLines } from './acc-bank.ts';
import { ensureBuiltinRules, autoCategorize, postLines } from './acc-rules.ts';
import { insights } from './acc-insights.ts';
import { buildReport, caPacket, reportPdf } from './acc-exports.ts';
import { pdfToLines } from './acc-parsers.ts';
import type { ParsedLine } from './acc-parsers.ts';

function sample() {
  const db = openDb(':memory:');
  ensureChart(db);
  ensureBuiltinRules(db);
  const bank = createBankAccount(db, { name: 'HDFC Current', bank: 'hdfc' }, 'test');
  setOpeningBalances(db, '2026-03-31', [{ account_id: bank.account_id, debit: 50000000, credit: 0 }], 'test');
  const lines: ParsedLine[] = [];
  let bal = 50000000;
  const add = (date: string, description: string, debit: number, credit: number) => {
    bal += credit - debit;
    lines.push({ date, value_date: null, description, ref: null, debit, credit, balance: bal });
  };
  for (let m = 4; m <= 11; m++) {
    const mm = String(m).padStart(2, '0');
    add(`2026-${mm}-01`, 'NEFT DR-HDFC0001-HOSTINGER INDIA-HOSTING', 99900, 0);
    add(`2026-${mm}-05`, 'NEFT DR-HDFC0001-KSEB LTD-ELECTRICITY', 300000 + m * 1000, 0);
    add(`2026-${mm}-10`, 'RAZORPAY SOFTWARE SETTLEMENT', 0, 4000000 + m * 100000);
  }
  add('2026-11-20', 'NEFT DR-HDFC0001-KSEB LTD-ELECTRICITY', 2500000, 0); // unusually large
  add('2026-11-21', 'UPI-ABC SPICES-abc@okhdfc-HDFC0001-6301-PAY', 750000, 0);
  add('2026-11-22', 'UPI-ABC SPICES-abc@okhdfc-HDFC0001-6302-PAY', 750000, 0); // duplicate?
  ingestLines(db, bank.id, null, lines);
  autoCategorize(db);
  postLines(db, (db.prepare("SELECT id FROM acc_bank_lines WHERE status = 'categorized'").all() as { id: number }[]).map((r) => r.id), 'test');
  // Razorpay settlements cleared gateway clearing; book the matching sales.
  postJournal(db, { date: '2026-11-30', narration: 'Online sales (sample)', lines: [{ account_id: accountByKey(db, 'gateway_clearing').id, debit: 39600000, credit: 0 }, { account_id: accountByKey(db, 'sales_online').id, debit: 0, credit: 39600000 }] }, 'test');
  return db;
}

test('insights: recurring, anomalies, duplicates, runway and summary', () => {
  const i = insights(sample(), '2026-11-30');
  assert.ok(i.recurring.some((r) => r.name === 'HOSTINGER INDIA' && r.every_days >= 28 && r.every_days <= 31));
  assert.ok(i.anomalies.some((a) => a.name.includes('Electricity')));
  assert.ok(i.duplicates.some((d) => d.name === 'ABC SPICES'));
  assert.ok(i.summary.length >= 3);
  assert.equal(i.trend.length, 12);
});

test('exports: report PDF reads back; CA packet is a zip', async () => {
  const db = sample();
  const pdf = reportPdf(buildReport(db, 'pl', '2026-04-01', '2027-03-31', 'quarter'));
  const text = await pdfToLines(pdf);
  assert.match(text, /Profit and loss/);
  assert.match(text, /Net profit/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-pk-'));
  const pk = caPacket(db, dir, '2026-06-01');
  assert.equal(pk.data.readUInt32LE(0), 0x04034b50);
  assert.ok(pk.data.includes(Buffer.from('Books FY 2026-27.xlsx')));
  fs.writeFileSync(path.join(dir, 'packet.zip'), pk.data);
  fs.rmSync(dir, { recursive: true, force: true });
});
