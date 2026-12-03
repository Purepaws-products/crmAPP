import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from './db.ts';
import { adjustStock, ensureCatalogue, getItemBySku, getItemDetail, onHand } from './inventory.ts';
import { advanceBatch, cancelBatch, completeBatch, getRecipe, listRecipes, saveRecipe, startBatch } from './production.ts';

// Test quantities and costs are made up for the arithmetic, not real recipe data.
const id = (db: Db, sku: string) => getItemBySku(db, sku)!.id;

function setup() {
  const db = openDb(':memory:');
  ensureCatalogue(db);
  const stock = (sku: string, change: number, unit_cost: number, lot_code: string, expires_at: string | null = null) =>
    adjustStock(db, id(db, sku), { change, reason: 'opening', note: null, unit_cost, lot_code, expires_at });
  stock('BEEF', 6000, 0.5, 'BEEF-OLD', '2026-12-08');
  stock('BEEF', 10000, 0.6, 'BEEF-NEW', '2026-12-20');
  stock('BLACK-PEPPER', 1000, 1, 'BP1');
  stock('SOY-SAUCE', 2000, 0.2, 'SOY1');
  stock('POUCH-50', 100, 6, 'P1');
  stock('O2-ABSORBER', 100, 2, 'O1');
  saveRecipe(db, id(db, 'OGB'), {
    meat_item_id: id(db, 'BEEF'),
    yield_pct: 40,
    notes: null,
    lines: [
      { item_id: id(db, 'BLACK-PEPPER'), basis: 'per_kg_meat', quantity: 10 },
      { item_id: id(db, 'SOY-SAUCE'), basis: 'per_kg_meat', quantity: 50 },
      { item_id: id(db, 'POUCH-50'), basis: 'per_pouch', quantity: 1 },
      { item_id: id(db, 'O2-ABSORBER'), basis: 'per_pouch', quantity: 1 },
    ],
  });
  return db;
}

describe('recipes', () => {
  test('estimates cost per kg of meat and per pouch from average costs', () => {
    const db = setup();
    const r = getRecipe(db, id(db, 'OGB'))!;
    // Beef average = (6000×0.5 + 10000×0.6) / 16000 = 0.5625/g → 562.5 per kg; pepper 10; soy 10.
    assert.equal(r.est_cost_per_kg_meat, 582.5);
    assert.equal(r.est_packaging_per_pouch, 8);
    // 1 kg raw at 40% yield = 400 g = 8 pouches of 50 g.
    assert.equal(r.est_cost_per_pouch, 582.5 / 8 + 8);
    const summary = listRecipes(db).find((s) => s.product_sku === 'OGB')!;
    assert.equal(summary.line_count, 4);
    assert.equal(listRecipes(db).find((s) => s.product_sku === 'FHB')!.recipe_id, null);
  });

  test('rejects packaging as an ingredient and combos as products', () => {
    const db = setup();
    assert.throws(
      () => saveRecipe(db, id(db, 'OGB'), { meat_item_id: null, yield_pct: null, notes: null, lines: [{ item_id: id(db, 'POUCH-50'), basis: 'per_kg_meat', quantity: 1 }] }),
      /pre-production/,
    );
    assert.throws(() => saveRecipe(db, id(db, 'CMBO_BEEF'), { meat_item_id: null, yield_pct: null, notes: null, lines: [] }), /single finished/);
  });
});

describe('batches', () => {
  const start = (db: Db, rawG = 8000) =>
    startBatch(db, {
      product_id: id(db, 'OGB'),
      meat_item_id: id(db, 'BEEF'),
      raw_meat_g: rawG,
      started_at: '2026-12-03',
      notes: null,
      ingredients: [
        { item_id: id(db, 'BEEF'), quantity: rawG },
        { item_id: id(db, 'BLACK-PEPPER'), quantity: 80 },
        { item_id: id(db, 'SOY-SAUCE'), quantity: 400 },
      ],
    });

  test('full flow: codes, FEFO deduction, two-step costs, finished lot and traceability', () => {
    const db = setup();
    const b = start(db);
    assert.equal(b.code, 'OGB001');
    assert.equal(b.status, 'prep');
    // 6 kg from the older lot first, then 2 kg from the newer one.
    assert.deepEqual(
      b.ingredients.filter((l) => l.sku === 'BEEF').map((l) => [l.lot_code, l.quantity]),
      [['BEEF-OLD', 6000], ['BEEF-NEW', 2000]],
    );
    assert.equal(b.ingredient_cost, 6000 * 0.5 + 2000 * 0.6 + 80 * 1 + 400 * 0.2);
    assert.equal(onHand(db, id(db, 'BEEF')), 8000);

    advanceBatch(db, b.id, 'marination');
    advanceBatch(db, b.id, 'drying');
    assert.throws(() => advanceBatch(db, b.id, 'prep'), /forward/);
    advanceBatch(db, b.id, 'packing');

    const done = completeBatch(db, b.id, {
      pouches: 60,
      dried_g: 3100,
      packed_at: '2026-12-06',
      best_before: null,
      packaging: [
        { item_id: id(db, 'POUCH-50'), quantity: 60 },
        { item_id: id(db, 'O2-ABSORBER'), quantity: 60 },
      ],
    });
    assert.equal(done.status, 'ready');
    assert.equal(done.packaging_cost, 60 * 6 + 60 * 2);
    assert.equal(done.best_before, '2027-06-04', '180 days after packing');
    assert.equal(done.cost_per_pouch, (done.ingredient_cost + done.packaging_cost) / 60);
    assert.equal(done.output_lot!.lot_code, 'OGB001');
    assert.equal(onHand(db, id(db, 'OGB')), 60);
    assert.equal(onHand(db, id(db, 'POUCH-50')), 40);
    assert.deepEqual(done.events.map((e) => e.status), ['prep', 'marination', 'drying', 'packing', 'ready']);

    // Backward: the finished lot points at its batch. Forward: the beef lot lists the batch it went into.
    const ogb = getItemDetail(db, id(db, 'OGB'))!;
    assert.equal(ogb.lots[0].batch_code, 'OGB001');
    const beef = getItemDetail(db, id(db, 'BEEF'))!;
    assert.deepEqual(beef.lots.find((l) => l.lot_code === 'BEEF-OLD')!.used_in!.map((u) => ({ ...u })), [{ batch_id: b.id, code: 'OGB001', quantity: 6000 }]);

    assert.equal(start(db, 1000).code, 'OGB002');
  });

  test('not enough meat blocks the batch and changes nothing', () => {
    const db = setup();
    assert.throws(() => start(db, 20000), /Not enough Beef/);
    assert.equal(onHand(db, id(db, 'BEEF')), 16000);
    assert.equal(onHand(db, id(db, 'BLACK-PEPPER')), 1000);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM production_batches').get()!.n, 0);
  });

  test('not enough packaging blocks finishing and leaves the batch in packing', () => {
    const db = setup();
    const b = start(db);
    advanceBatch(db, b.id, 'packing');
    assert.throws(
      () => completeBatch(db, b.id, { pouches: 150, dried_g: null, packed_at: '2026-12-06', best_before: '2027-03-01', packaging: [{ item_id: id(db, 'POUCH-50'), quantity: 150 }] }),
      /Not enough Black zip pouch/,
    );
    assert.equal(onHand(db, id(db, 'OGB')), 0);
    const again = completeBatch(db, b.id, { pouches: 50, dried_g: null, packed_at: '2026-12-06', best_before: '2027-03-01', packaging: [] });
    assert.equal(again.best_before, '2027-03-01', 'a batch can set its own best-before');
  });

  test('cancelling keeps what was used and stops the batch', () => {
    const db = setup();
    const b = start(db);
    const c = cancelBatch(db, b.id, 'Power cut during drying');
    assert.equal(c.status, 'cancelled');
    assert.equal(onHand(db, id(db, 'BEEF')), 8000);
    assert.throws(() => completeBatch(db, b.id, { pouches: 1, dried_g: null, packed_at: '2026-12-06', best_before: null, packaging: [] }), /cancelled/);
  });
});

describe('production API', () => {
  test('saves a recipe, starts, moves and finishes a batch over HTTP', async () => {
    const { createApp } = await import('./app.ts');
    const db = setup();
    const server = createApp(db).listen(0);
    await new Promise((r) => server.once('listening', r));
    const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}/api/erp`;
    const send = async (method: string, url: string, body?: unknown) => {
      const res = await fetch(base + url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    try {
      const ogb = id(db, 'OGB');
      assert.equal((await send('GET', `/recipes/${ogb}`)).body.yield_pct, 40);
      const started = await send('POST', '/batches', {
        product_id: ogb, meat_item_id: id(db, 'BEEF'), raw_meat_g: 2000, started_at: '2026-12-03', notes: '',
        ingredients: [{ item_id: id(db, 'BEEF'), quantity: 2000 }],
      });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      assert.equal((await send('POST', `/batches/${started.body.id}/status`, { status: 'packing' })).status, 200);
      const done = await send('POST', `/batches/${started.body.id}/complete`, {
        pouches: 16, dried_g: '', packed_at: '2026-12-05', best_before: '', packaging: [{ item_id: id(db, 'POUCH-50'), quantity: 16 }],
      });
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(done.body.best_before, '2027-06-03');
      assert.equal((await send('GET', '/batches?open=0')).body.length, 1);
      assert.equal((await send('POST', '/batches', { product_id: ogb, raw_meat_g: 1, started_at: 'soon', ingredients: [] })).status, 400);
    } finally {
      server.close();
    }
  });
});
