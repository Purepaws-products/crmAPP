import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { googleBalance, metaBalance, parseAvailable, setGoogleBalance } from './ad-balance.ts';
import { balanceLevel } from '../shared/ad-balance.ts';
import type { MetaAdsConfig, MetaGet } from './meta-ads.ts';
import type { GoogleSearch } from './google-ads.ts';

const NOW = new Date('2026-12-26T06:00:00Z');
const cfg: MetaAdsConfig = { token: 't', accountId: 'act_123', base: 'https://graph.facebook.com/v23.0', historyDays: 30 };
const spend = (db: Db, platform: string, date: string, rupees: number) =>
  db.prepare("INSERT INTO ad_daily (platform, ad_id, date, spend) VALUES (?, 'a', ?, ?)").run(platform, date, rupees);

describe('ad account balances', () => {
  test("Meta prepaid: Meta's available balance, and days left at the last week's spend", async () => {
    const db = openDb(':memory:');
    for (let d = 19; d <= 25; d++) spend(db, 'meta', `2026-12-${d}`, 100);
    let asked = '';
    const get: MetaGet = async (p) => ((asked = p), { is_prepay_account: true, funding_source_details: { display_string: 'Available balance (₹1,250.50 INR)' }, amount_spent: '500000', spend_cap: '0' });
    const b = await metaBalance(db, cfg, get, NOW);
    assert.match(asked, /^act_123\?fields=/);
    assert.equal(b.left, 1250.5);
    assert.equal(b.source, 'meta_prepaid');
    assert.equal(b.per_day, 100);
    assert.equal(b.days_left, 12.5);
    assert.equal(balanceLevel(b), 'ok');
    // Read again within 30 minutes: from the cache, Meta isn't asked.
    let again = false;
    await metaBalance(db, cfg, async () => ((again = true), {}), new Date(NOW.getTime() + 60_000));
    assert.equal(again, false);
  });

  test('Meta spending limit and postpaid', async () => {
    const db = openDb(':memory:');
    const capped = await metaBalance(db, cfg, async () => ({ is_prepay_account: false, spend_cap: '300000', amount_spent: '250000' }), NOW, true);
    assert.deepEqual([capped.source, capped.left], ['meta_cap', 500]);
    assert.equal(balanceLevel(capped), 'ok', 'no spend yet: no days to count, ₹500 is above the low mark');
    const card = await metaBalance(db, cfg, async () => ({ is_prepay_account: false, spend_cap: '0', balance: '12345' }), NOW, true);
    assert.deepEqual([card.source, card.owed, card.left], ['meta_postpaid', 123.45, null]);
    assert.equal(parseAvailable('Visa *1234'), null);
  });

  test('Google: the typed amount minus the spend synced since, or the account budget when Google has one', async () => {
    const db = openDb(':memory:');
    const none: GoogleSearch = async () => [];
    setGoogleBalance(db, 2000, new Date('2026-12-22T10:00:00Z'));
    spend(db, 'google', '2026-12-22', 300); // the day it was typed: not taken off again
    spend(db, 'google', '2026-12-23', 200);
    spend(db, 'google', '2026-12-24', 200);
    const b = await googleBalance(db, true, none, NOW);
    assert.equal(b.source, 'google_entered');
    assert.equal(b.left, 1600);
    assert.deepEqual(b.entered, { amount: 2000, at: '2026-12-22T10:00:00.000Z', spent_since: 400 });
    assert.equal(b.per_day, 100);
    assert.equal(b.days_left, 16);
    const budget: GoogleSearch = async () => [{ accountBudget: { approvedSpendingLimitMicros: '5000000000', amountServedMicros: '4800000000' } }];
    const g = await googleBalance(db, true, budget, NOW, true);
    assert.deepEqual([g.source, g.left, balanceLevel(g)], ['google_budget', 200, 'low']);
  });
});
