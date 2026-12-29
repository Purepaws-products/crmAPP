import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { importWooOrders, type WooOrderFull } from './order-sync.ts';
import { goLive } from './orders.ts';
import { audienceMembers } from './meta-audiences.ts';
import { segmentReport, sendCampaignEmails, startCampaign, verdict } from './segments.ts';
import { segmentOf } from '../shared/segments.ts';
import type { EmailConfig } from './email.ts';

const NOW = new Date('2026-12-10T08:00:00Z'); // 1.30 pm in India
const cfg = { publicUrl: 'https://crm.example', shopUrl: 'https://shop.example', from: 'Test <t@example.com>', brand: 'Test', address: 'Kochi', timezone: 'Asia/Kolkata', sendHours: [9, 19] } as unknown as EmailConfig;
// All names and numbers are made up.
const order = (n: number, when: string): WooOrderFull => ({
  id: n, number: String(n), status: 'processing', total: '500', date_created_gmt: when, date_paid_gmt: when,
  billing: { first_name: `Buyer${n}`, last_name: 'Test', email: `b${n}@example.com`, phone: `90000001${String(n).padStart(2, '0')}` }, line_items: [],
});

function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  goLive(db, new Date('2026-10-01T00:00:00Z'));
  importWooOrders(db, Array.from({ length: 10 }, (_, i) => order(i + 1, '2026-12-01T06:00:00')), NOW);
  return db;
}

describe('Segments', () => {
  test('one rule for every screen', () => {
    assert.deepEqual(
      [segmentOf(3, 10), segmentOf(2, 80), segmentOf(1, 5), segmentOf(2, 150), segmentOf(1, 100), segmentOf(5, 400)],
      ['champions', 'loyal', 'new', 'at_risk', 'one_time', 'lost'],
    );
  });

  test('email goes to all but the people left out, who stay off the ad list too', async () => {
    const db = setup();
    assert.equal(audienceMembers(db, 'seg_new', '2026-12-10').length, 10);
    startCampaign(db, { name: 'Welcome', segment: 'new', channel: 'email', holdout_pct: 20, subject: 'Hello', body: 'Hi {{first_name}}' }, NOW);
    assert.equal(audienceMembers(db, 'seg_new', '2026-12-10').length, 8);
    assert.throws(() => startCampaign(db, { name: 'x', segment: 'lost', channel: 'ads', holdout_pct: 20 }, NOW), /Nobody/);

    const sent: string[] = [];
    const sender = async (m: { to: string }) => (sent.push(m.to), { id: 'x' });
    await sendCampaignEmails(db, cfg, sender, 'secret', NOW);
    await sendCampaignEmails(db, cfg, sender, 'secret', NOW);
    assert.equal(sent.length, 8);

    // A later order counts for whichever group the buyer is in.
    importWooOrders(db, [{ ...order(1, '2026-12-12T06:00:00'), id: 100, number: '100' }], new Date('2026-12-12T08:00:00Z'));
    const [c] = segmentReport(db, new Date('2026-12-15T08:00:00Z')).campaigns;
    assert.deepEqual([c.sent, c.waiting, c.messaged.people, c.held_out.people, c.messaged.ordered + c.held_out.ordered], [8, 0, 8, 2, 1]);
    assert.equal(c.verdict, 'too_small');
  });

  test('a difference is only claimed when it is bigger than chance', () => {
    const g = (people: number, ordered: number) => ({ people, ordered, ordered_pct: 0, value_per_person: 0 });
    assert.equal(verdict(g(200, 40), g(200, 15)), 'better');
    assert.equal(verdict(g(200, 22), g(200, 18)), 'no_difference');
    assert.equal(verdict(g(200, 40), g(0, 0)), 'no_holdout');
  });
});
