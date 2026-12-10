import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import Anthropic from '@anthropic-ai/sdk';
import { openDb } from './db.ts';
import { createApp } from './app.ts';
import { claudeProblem } from './claude-errors.ts';
import { directShot } from './content-images.ts';
import type { ContentCaller } from './content-ai.ts';

const apiError = (status: number, message: string) => Anthropic.APIError.generate(status, { type: 'error', error: { type: 'x', message } }, undefined, new Headers());
const broke = (async () => {
  throw apiError(400, 'Your credit balance is too low to access the Anthropic API.');
}) as unknown as ContentCaller;

test('Claude errors are put in plain words', () => {
  assert.match(claudeProblem(apiError(400, 'Your credit balance is too low'))!, /out of credit/);
  assert.match(claudeProblem(apiError(401, 'invalid x-api-key'))!, /key/);
  assert.match(claudeProblem(apiError(529, 'Overloaded'))!, /busy/);
  assert.match(claudeProblem(new Anthropic.APIConnectionError({ message: 'x' }))!, /reach/);
  assert.equal(claudeProblem(new Error('other')), null);
});

test('the page is told about missing credit instead of "Internal server error"', async () => {
  const srv = createApp(openDb(':memory:'), { requirePasswordForSync: false, contentCaller: broke, contentGraph: null }).listen(0);
  try {
    await new Promise((r) => srv.once('listening', r));
    const res = await fetch(`http://127.0.0.1:${(srv.address() as AddressInfo).port}/api/content/plan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ from: '2026-12-11', weeks: 1, per_week: 2, channels: ['instagram'], stories: false, carousels: false, brief: '' }),
    });
    assert.equal(res.status, 502);
    assert.match(((await res.json()) as { error: string }).error, /out of credit/);
  } finally {
    srv.close();
  }
});

test('a picture direction still comes back when Claude has no credit', async () => {
  const d = await directShot(openDb(':memory:'), broke, { brief: 'Jerky on slate', mode: 'scene', format: 'post', sku: null });
  assert.match(d.prompt, /Jerky on slate/);
  assert.match(d.notes, /out of credit/);
});
