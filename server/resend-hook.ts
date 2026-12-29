// Resend tells us when an email bounces for good or is marked as spam; we stop writing to that address.
// Signed the Svix way; refused until RESEND_WEBHOOK_SECRET is set.
import crypto from 'node:crypto';
import express from 'express';
import type { Db } from './db.ts';
import { suppress } from './suppression.ts';

export function validSignature(secret: string, id: string, timestamp: string, body: Buffer, header: string, now = new Date()) {
  if (!id || Math.abs(now.getTime() / 1000 - Number(timestamp)) > 300 || !Number(timestamp)) return false;
  const want = crypto
    .createHmac('sha256', Buffer.from(secret.replace(/^whsec_/, ''), 'base64'))
    .update(`${id}.${timestamp}.`)
    .update(body)
    .digest();
  return header.split(' ').some((part) => {
    const got = Buffer.from(part.split(',')[1] ?? '', 'base64');
    return got.length === want.length && crypto.timingSafeEqual(got, want);
  });
}

export function applyResendEvent(db: Db, event: { type?: string; data?: { to?: string[] | string; bounce?: { type?: string; message?: string } } }) {
  const bounced = event.type === 'email.bounced' && event.data?.bounce?.type?.toLowerCase() !== 'transient';
  if (!bounced && event.type !== 'email.complained') return 0;
  const to = [event.data?.to ?? []].flat();
  for (const address of to) suppress(db, address, bounced ? 'bounce' : 'complaint', event.data?.bounce?.message ?? null);
  return to.length;
}

export function resendWebhook(db: Db, secret: string | null) {
  const r = express.Router();
  r.post('/', express.raw({ type: '*/*', limit: '200kb' }), (req, res) => {
    const h = (name: string) => req.get(name) ?? '';
    if (!secret || !Buffer.isBuffer(req.body) || !validSignature(secret, h('svix-id'), h('svix-timestamp'), req.body, h('svix-signature'))) return void res.status(401).end();
    try {
      applyResendEvent(db, JSON.parse(req.body.toString('utf8')));
    } catch {
      return void res.status(400).end();
    }
    res.status(200).end();
  });
  return r;
}
