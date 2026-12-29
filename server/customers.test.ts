import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { ensureCatalogue } from './inventory.ts';
import { insertOrder } from './orders.ts';
import { customerReport } from './customers.ts';

const NOW = new Date('2026-12-15T06:00:00Z');
let n = 1;
// All names, phones and numbers are made up.
function sale(db: Db, placed: string, extra: Record<string, unknown> = {}) {
  return insertOrder(db, {
    channel: 'website', number: `#${n++}`, lead_id: null, customer_name: 'Test Buyer', phone_raw: null, email: null,
    address_1: null, address_2: null, city: null, state: null, postcode: null, stage: 'new', payment_status: 'paid',
    payment_method: 'upi', total: 1000, currency: 'INR', notes: null, placed_at: placed, items: [], ...extra,
  } as never);
}

describe('Customer value', () => {
  test('phone and email join one person; cohorts, repeats and cost of winning a customer', () => {
    const db = openDb(':memory:');
    ensureCatalogue(db);
    const a = sale(db, '2026-08-10T06:00:00Z', { phone_raw: '9000000001', email: 'a@example.com' });
    sale(db, '2026-09-09T06:00:00Z', { email: 'A@example.com' });
    sale(db, '2026-08-20T06:00:00Z', { phone_raw: '9000000002' });
    sale(db, '2026-12-01T06:00:00Z', { phone_raw: '9000000003' });
    sale(db, '2026-12-02T06:00:00Z', { phone_raw: '9000000009', payment_status: 'pending' }); // not a sale
    db.prepare("UPDATE orders SET attr_channel = 'meta_ads' WHERE id = ?").run(a);
    db.prepare("INSERT INTO ad_daily (platform, ad_id, date, spend) VALUES ('meta', 'x', '2026-08-11', 300)").run();

    const r = customerReport(db, { now: NOW });
    assert.equal(r.customers, 3);
    assert.equal(r.repeat_customers, 1);
    assert.equal(r.median_days_to_second, 30);
    assert.equal(r.repeat_90d_rate, 50);
    const aug = r.cohorts.find((c) => c.month === '2026-08')!;
    assert.deepEqual([aug.customers, aug.active_pct[0], aug.active_pct[1]], [2, 100, 50]);
    assert.ok(aug.value[1] > aug.value[0]);
    const m = r.acquisition.find((x) => x.month === '2026-08')!;
    assert.deepEqual([m.new_customers, m.from_ads, m.cost_per_ad_customer, m.blended_cost], [2, 1, 300, 150]);
  });
});
