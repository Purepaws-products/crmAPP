// /api/bot: the chat menu's words and hours, and trying it without sending anything.
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { parse } from './http.ts';
import { waSettings } from './whatsapp.ts';
import { botContent, hoursText, saveBotContent, teamOpen } from './bot-settings.ts';
import { tryBot } from './chatbot.ts';
import { chatOrderOn, chatOrderProblem, setChatOrderOn } from './chat-order.ts';
import { normalizeIndianPhone } from '../shared/orders.ts';
import { BOT_CHANNELS, type BotStatus } from '../shared/bot.ts';

export function botRouter(db: Db) {
  const r = express.Router();
  const status = (): BotStatus => {
    const c = waSettings(db);
    return { content: botContent(db), open_now: teamOpen(db), hours_text: hoursText(db), contact_phone: c.contact_phone, contact_email: c.contact_email };
  };

  r.get('/', (_req, res) => {
    res.json(status());
  });

  r.put('/', (req, res) => {
    const body = parse(
      z.object({
        welcome: z.string().min(1).max(900).optional(),
        hours: z.object({ days: z.array(z.number().int().min(0).max(6)).max(7), start: z.string(), end: z.string() }).optional(),
        delivery_note: z.string().max(900).optional(),
        bulk_text: z.string().max(900).optional(),
        faqs: z.array(z.object({ id: z.string().max(40), question: z.string().max(40), answer: z.string().max(900), keywords: z.string().max(400) })).max(24).optional(),
        claude_fallback: z.boolean().optional(),
      }),
      req.body,
    );
    saveBotContent(db, body);
    res.json(status());
  });

  // Ordering in the WhatsApp chat.
  const orderStatus = () => ({ on: chatOrderOn(db), problem: chatOrderProblem(db) });
  r.get('/chat-order', (_req, res) => {
    res.json(orderStatus());
  });
  r.put('/chat-order', (req, res) => {
    setChatOrderOn(db, parse(z.object({ on: z.boolean() }), req.body).on);
    res.json(orderStatus());
  });

  // Questions the bot couldn't answer: to turn into FAQs.
  r.get('/unanswered', (_req, res) => {
    res.json(
      db.prepare('SELECT id, channel, text, created_at FROM bot_unanswered WHERE done_at IS NULL ORDER BY id DESC LIMIT 100').all(),
    );
  });
  r.post('/unanswered/done', (req, res) => {
    const { ids } = parse(z.object({ ids: z.array(z.number().int()).min(1).max(100) }), req.body);
    const stmt = db.prepare('UPDATE bot_unanswered SET done_at = ? WHERE id = ? AND done_at IS NULL');
    const now = new Date().toISOString();
    for (const id of ids) stmt.run(now, id);
    res.json({ ok: true });
  });

  r.post('/try', (req, res) => {
    const b = parse(
      z.object({
        key: z.string().min(4).max(60),
        channel: z.enum(BOT_CHANNELS),
        text: z.string().max(1000).nullable().optional(),
        payload: z.string().max(200).nullable().optional(),
        phone: z.string().max(20).nullable().optional(),
        reset: z.boolean().optional(),
      }),
      req.body,
    );
    res.json(tryBot(db, b.channel, b.key, { text: b.text ?? null, payload: b.payload ?? null, media: false }, { phone: b.phone ? normalizeIndianPhone(b.phone) : null, reset: b.reset }));
  });

  return r;
}
