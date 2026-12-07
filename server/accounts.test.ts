import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import {
  accountByKey,
  accountLedger,
  ensureChart,
  postJournal,
  reverseJournal,
  setLockDate,
  setOpeningBalances,
  trialBalance,
  verifyAudit,
} from './accounts.ts';

function setup() {
  const db = openDb(':memory:');
  ensureChart(db);
  const id = (k: string) => accountByKey(db, k).id;
  return { db, id };
}

describe('ledger', () => {
  test('posts balanced journals and refuses unbalanced ones', () => {
    const { db, id } = setup();
    const j = postJournal(db, { date: '2026-11-02', narration: 'Cash sale', lines: [
      { account_id: id('cash'), debit: 125050, credit: 0 },
      { account_id: id('sales_b2b'), debit: 0, credit: 125050 },
    ] }, 'test');
    assert.equal(j.total, 125050);
    assert.throws(() => postJournal(db, { date: '2026-11-02', narration: 'bad', lines: [
      { account_id: id('cash'), debit: 100, credit: 0 },
      { account_id: id('sales_b2b'), debit: 0, credit: 99 },
    ] }, 'test'), /must be equal/);
    const tb = trialBalance(db, null);
    assert.equal(tb.reduce((s, r) => s + r.balance, 0), 0);
  });

  test('journals are immutable; reversal nets to zero once', () => {
    const { db, id } = setup();
    const j = postJournal(db, { date: '2026-11-03', narration: 'Rent', lines: [
      { account_id: accountByKey(db, 'misc_expense').id, debit: 1500000, credit: 0 },
      { account_id: id('cash'), debit: 0, credit: 1500000 },
    ] }, 'test');
    assert.throws(() => db.prepare('UPDATE acc_lines SET debit = 1 WHERE journal_id = ?').run(j.id), /cannot be changed/);
    assert.throws(() => db.prepare('DELETE FROM acc_journals WHERE id = ?').run(j.id), /cannot be deleted/);
    reverseJournal(db, j.id, 'test');
    assert.throws(() => reverseJournal(db, j.id, 'test'), /already been reversed/);
    assert.equal(trialBalance(db, null).every((r) => r.balance === 0), true);
  });

  test('period lock blocks posting on or before the lock date', () => {
    const { db, id } = setup();
    setLockDate(db, '2026-09-30', 'test');
    const lines = [{ account_id: id('cash'), debit: 100, credit: 0 }, { account_id: id('capital'), debit: 0, credit: 100 }];
    assert.throws(() => postJournal(db, { date: '2026-09-30', narration: 'x', lines }, 'test'), /locked/);
    assert.throws(() => db.prepare("INSERT INTO acc_journals (date, narration, source, created_at, created_by) VALUES ('2026-01-01','x','manual','','')").run(), /locked/);
    postJournal(db, { date: '2026-10-01', narration: 'ok', lines }, 'test');
  });

  test('opening balances balance against opening equity and can be replaced', () => {
    const { db, id } = setup();
    setOpeningBalances(db, '2026-03-31', [{ account_id: id('cash'), debit: 5000000, credit: 0 }, { account_id: id('payable'), debit: 0, credit: 1200000 }], 'test');
    setOpeningBalances(db, '2026-03-31', [{ account_id: id('cash'), debit: 6000000, credit: 0 }], 'test');
    const led = accountLedger(db, id('cash'), '2026-04-01', '2027-03-31');
    assert.equal(led.opening, 6000000);
    const eq = trialBalance(db, null).find((r) => r.account_id === id('opening_equity'));
    assert.equal(eq?.balance, -6000000);
    assert.equal(verifyAudit(db), true);
  });
});

test('an older proprietor chart is moved to company accounts', () => {
  const db = openDb(':memory:');
  ensureChart(db);
  db.prepare("DELETE FROM acc_accounts WHERE system_key = 'director_loan'").run();
  db.prepare("UPDATE acc_accounts SET name = 'Owner''s capital' WHERE system_key = 'capital'").run();
  db.prepare("INSERT INTO acc_accounts (code, name, type, subtype, system_key, created_at) VALUES ('3100', 'Drawings', 'equity', 'equity', 'drawings', '2026-01-01')").run();
  ensureChart(db);
  const byKey = (k: string) => db.prepare('SELECT name, archived FROM acc_accounts WHERE system_key = ?').get(k) as { name: string; archived: number };
  assert.equal(byKey('capital').name, 'Share capital');
  assert.equal(byKey('director_loan').name, "Director's loan account");
  assert.equal(byKey('drawings').archived, 1);
});
