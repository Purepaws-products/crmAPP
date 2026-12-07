// Synthetic sample statements only: no real bank data.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openDb } from './db.ts';
import { ensureChart } from './accounts.ts';
import { createBankAccount, importStatement, listBankLines } from './acc-bank.ts';
import { setAutopostFrom } from './acc-autopost.ts';
import { parseAmount, parseDate, parseStatementText, pdfToLines } from './acc-parsers.ts';

const HDFC_CSV = ` Date     ,Narration                                    ,Value Dat,Debit Amount       ,Credit Amount      ,Chq/Ref Number   ,Closing Balance
 01/11/26  ,UPI-RAHUL MENON-rahul@okaxis-SBIN0001234-630512345678-JERKY ORDER ,01/11/26 ,0.00 ,1250.00 ,0000630512345678 ,51250.00
 02/11/26  ,NEFT DR-KSEB LTD-ELECTRICITY BILL OCT                 ,02/11/26 ,3420.50 ,0.00 ,N306261234567890 ,47829.50
 03/11/26  ,POS 416021XXXXXX1234 AMAZON WEB SERVICES              ,03/11/26 ,1999.00 ,0.00 ,0000000000000000 ,45830.50
 05/11/26  ,RAZORPAY SOFTWARE PVT LTD SETTLEMENT                 ,05/11/26 ,0.00 ,18760.25 ,AXISP00412345678 ,64590.75
`;

const SBI_CSV = `Account Name,:,KOCHIN JERKY
Account Number,:,XXXXXXX1234
Txn Date,Value Date,Description,Ref No./Cheque No.,Debit,Credit,Balance
4 Nov 2026,4 Nov 2026,TO TRANSFER-UPI/DR/630811112222/ABC SPICES/Spice purchase,TRANSFER TO 4897691162093,"12,500.00",,"1,02,500.00"
6 Nov 2026,6 Nov 2026,BY TRANSFER-NEFT*ICIC0000001*WHOLESALE BUYER,TRANSFER FROM 3199,,"40,000.00","1,42,500.00"
`;

const PDF_TEXT = [
  'HDFC BANK LIMITED',
  'Statement of account',
  'Date Narration Chq./Ref.No. Value Dt Withdrawal Amt. Deposit Amt. Closing Balance',
  '01/11/26 UPI-RAHUL MENON-rahul@okaxis-JERKY 0000630512345678 01/11/26 1,250.00 51,250.00',
  'ORDER 1042',
  '02/11/26 NEFT DR-KSEB LTD-ELECTRICITY N306261234567890 02/11/26 3,420.50 47,829.50',
  '05/11/26 RAZORPAY SOFTWARE SETTLEMENT AXISP00412345678 05/11/26 18,760.25 66,589.75',
  'STATEMENT SUMMARY :-',
  'Opening Balance Dr Count Cr Count Debits Credits Closing Bal',
  '50,000.00 1 2 3,420.50 20,010.25 66,589.75',
];

describe('statement parsing', () => {
  test('primitives', () => {
    assert.equal(parseDate('01/11/26'), '2026-11-01');
    assert.equal(parseDate('4 Nov 2026'), '2026-11-04');
    assert.equal(parseDate('04-Nov-2026'), '2026-11-04');
    assert.equal(parseAmount('1,02,500.00'), 10250000);
    assert.equal(parseAmount('500.00 Dr'), -50000);
    assert.equal(parseAmount(''), 0);
  });

  test('HDFC delimited export', () => {
    const r = parseStatementText(HDFC_CSV, 'csv');
    assert.equal(r.parser, 'hdfc');
    assert.equal(r.lines.length, 4);
    assert.equal(r.balance_breaks, 0);
    assert.deepEqual([r.lines[1].debit, r.lines[1].credit, r.lines[1].ref], [342050, 0, 'N306261234567890']);
    assert.equal(r.lines[2].ref, null);
  });

  test('generic reader handles an SBI-style export with preamble rows', () => {
    const r = parseStatementText(SBI_CSV, 'csv');
    assert.equal(r.parser, 'generic');
    assert.equal(r.lines.length, 2);
    assert.equal(r.lines[0].debit, 1250000);
    assert.equal(r.lines[1].credit, 4000000);
    assert.equal(r.balance_breaks, 0);
  });

  test('PDF text layout: wrapped narration, debit/credit from balance movement', () => {
    const r = parseStatementText(PDF_TEXT.join('\n'), 'pdf', 'hdfc');
    assert.equal(r.parser, 'hdfc');
    assert.equal(r.lines.length, 3);
    assert.equal(r.lines[0].credit, 125000);
    assert.match(r.lines[0].description, /JERKY ORDER 1042/);
    assert.equal(r.lines[1].debit, 342050);
    assert.equal(r.lines[2].credit, 1876025);
    assert.equal(r.balance_breaks, 0);
  });

  test('page footers and the next page header are not glued onto a narration', () => {
    const lines = [...PDF_TEXT.slice(0, 5), 'SAMPLE BANK LIMITED *Closing balance includes funds earmarked', 'State account branch GSTN:32AAAAA0000A1Z5', 'Page No .: 2', 'Account Branch : SAMPLE', ...PDF_TEXT.slice(5)];
    const r = parseStatementText(lines.join('\n'), 'pdf', 'hdfc');
    assert.equal(r.lines.length, 3);
    assert.doesNotMatch(r.lines[0].description, /GSTN|Page/);
  });

  test('reads text out of a real PDF file', async () => {
    const text = await pdfToLines(makePdf(PDF_TEXT));
    const r = parseStatementText(text, 'pdf', 'hdfc');
    assert.equal(r.lines.length, 3);
  });
});

describe('statement import', () => {
  test('keeps the file, refuses the same file twice, and dedupes overlapping statements', async () => {
    const db = openDb(':memory:');
    ensureChart(db);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-'));
    const bank = createBankAccount(db, { name: 'HDFC Current', bank: 'hdfc', number_last4: '1234' }, 'test');
    assert.equal(bank.code, '1100');
    const first = await importStatement(db, dir, bank.id, Buffer.from(HDFC_CSV), 'nov.csv');
    assert.equal(first.added, 4);
    assert.equal(fs.readdirSync(path.join(dir, 'statements')).length, 1);
    await assert.rejects(importStatement(db, dir, bank.id, Buffer.from(HDFC_CSV), 'nov.csv'), /already imported/);
    // Same period as a PDF: first two lines overlap the CSV, the Razorpay line has a different balance here.
    const pdf = await importStatement(db, dir, bank.id, makePdf(PDF_TEXT), 'nov.pdf');
    assert.equal(pdf.duplicates, 2);
    assert.equal(listBankLines(db, { bank_account_id: bank.id }).total, 5);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('lines before the books start are kept as ignored history', async () => {
    const db = openDb(':memory:');
    ensureChart(db);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-'));
    const bank = createBankAccount(db, { name: 'HDFC Current', bank: 'hdfc', number_last4: '1234' }, 'test');
    await importStatement(db, dir, bank.id, Buffer.from(HDFC_CSV), 'nov.csv');
    setAutopostFrom(db, '2026-11-03');
    const st = listBankLines(db, { bank_account_id: bank.id }).lines.map((l) => l.status).sort();
    assert.deepEqual(st, ['ignored', 'ignored', 'new', 'new']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

/** Builds a minimal one-page PDF with one text line per entry. */
function makePdf(lines: string[]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const content = lines.map((l, i) => `BT /F1 9 Tf 30 ${800 - i * 14} Td (${esc(l)}) Tj ET`).join('\n');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
