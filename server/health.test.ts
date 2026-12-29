import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, setSetting } from './db.ts';
import { healthReport, jobFailed, jobOk, jobScheduled, resetJobs, runHealthCheck } from './health.ts';
import { listErrors } from './error-log.ts';

const at = (min: number) => new Date(Date.parse('2026-12-10T00:00:00Z') + min * 60_000);
const ids = (db: ReturnType<typeof openDb>, min: number) => healthReport(db, at(min)).problems.map((p) => p.id);

describe('Feeds and jobs', () => {
  test('a job is stopped after three silent turns or three failures in a row', () => {
    const db = openDb(':memory:');
    jobScheduled(db, 'Store orders', 30, at(0));
    jobOk(db, 'Store orders', at(10));
    assert.deepEqual(ids(db, 90), []);
    assert.deepEqual(ids(db, 101), ['job:Store orders']);
    jobOk(db, 'Store orders', at(110));
    for (const m of [111, 112, 113]) jobFailed(db, 'Store orders', new Error('store said no'), at(m));
    assert.match(healthReport(db, at(114)).problems[0].detail, /store said no/);
    resetJobs(db);
    assert.deepEqual(ids(db, 500), []); // no longer scheduled
  });

  test('a new problem is logged and emailed once, then marked fixed when it clears', async () => {
    const db = openDb(':memory:');
    setSetting(db, 'ads_report', JSON.stringify({ emails: ['owner@example.com'], phones: [] }));
    jobScheduled(db, 'Zoho invoices', 30, at(0));
    const sent: string[] = [];
    const deps = { sender: async (m: { subject: string }) => (sent.push(m.subject), { id: 'x' }), crmUrl: null };
    await runHealthCheck(db, deps, at(200));
    await runHealthCheck(db, deps, at(215));
    assert.equal(listErrors(db, { open: true }).length, 1);
    assert.equal(sent.length, 1);
    jobOk(db, 'Zoho invoices', at(220));
    await runHealthCheck(db, deps, at(225));
    assert.equal(listErrors(db, { open: true }).length, 0);
  });
});
