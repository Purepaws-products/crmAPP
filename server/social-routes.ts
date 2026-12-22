// /api/social: the Instagram and Facebook inbox, its settings and the "try it" box.
import express from 'express';
import { z } from 'zod';
import type { Db } from './db.ts';
import { HttpError, parse } from './http.ts';
import { claudeProblem } from './claude-errors.ts';
import { httpGraph, socialConfigFromEnv, type Graph } from './content-publish.ts';
import {
  connectSocial,
  getSocialThread,
  graphSender,
  isChannel,
  listSocialChats,
  markSocialRead,
  queueTeamReply,
  saveSocialSettings,
  sendQueued,
  socialStatus,
  trySocial,
  type SocialCaller,
  type SocialSender,
} from './social-chat.ts';
import { SOCIAL_CHANNELS } from '../shared/social.ts';

export interface SocialRouteOptions {
  secret: string;
  publicUrl: string | null;
  blocked: string | null;
  caller: SocialCaller | null;
  /** For tests. */
  graph?: Graph | null;
  sender?: SocialSender;
}

export function socialRouter(db: Db, opts: SocialRouteOptions) {
  const r = express.Router();
  const env = socialConfigFromEnv();
  const graph = () => {
    const g = opts.graph !== undefined ? opts.graph : env.token ? httpGraph(env.base, env.token) : null;
    if (!g) throw new HttpError(400, `Connect Meta first. Missing on the server: ${env.missing.join(', ')}.`);
    return g;
  };
  const sender = () => opts.sender ?? graphSender(db, graph());
  const status = () => socialStatus(db, { secret: opts.secret, publicUrl: opts.publicUrl, blocked: opts.blocked, aiReady: !!opts.caller, graphMissing: opts.graph ? [] : env.missing });
  const chatOf = (p: Record<string, string>) => {
    if (!isChannel(p.channel)) throw new HttpError(404, 'Conversation not found.');
    return { channel: p.channel, userId: String(p.userId) };
  };

  r.get('/status', (_req, res) => {
    res.json(status());
  });

  r.put('/settings', (req, res) => {
    const s = parse(
      z.object({
        welcome_on: z.boolean().optional(),
        ai_on: z.boolean().optional(),
        instagram_on: z.boolean().optional(),
        facebook_on: z.boolean().optional(),
        shop_url: z.string().max(300).optional(),
        welcome_text: z.string().max(900).optional(),
      }),
      req.body,
    );
    saveSocialSettings(db, s);
    res.json(status());
  });

  r.post('/connect', async (_req, res) => {
    const url = status().webhook_url;
    if (!url) throw new HttpError(400, 'Set PUBLIC_URL on the server first: Meta needs an address to send messages to.');
    await connectSocial(db, graph(), url, opts.secret);
    res.json(status());
  });

  r.get('/chats', (req, res) => {
    res.json(listSocialChats(db, String(req.query.search ?? '')));
  });

  r.get('/chats/:channel/:userId', (req, res) => {
    const { channel, userId } = chatOf(req.params);
    const t = getSocialThread(db, channel, userId);
    if (!t) throw new HttpError(404, 'Conversation not found.');
    res.json(t);
  });

  r.post('/chats/:channel/:userId/read', (req, res) => {
    const { channel, userId } = chatOf(req.params);
    markSocialRead(db, channel, userId);
    res.json({ ok: true });
  });

  r.post('/chats/:channel/:userId/reply', async (req, res) => {
    const { channel, userId } = chatOf(req.params);
    const { text } = parse(z.object({ text: z.string().min(1).max(2000) }), req.body);
    queueTeamReply(db, channel, userId, text);
    // Sent now; a failure shows on the message, and the inbox says why.
    await sendQueued(db, sender()).catch(() => 0);
    res.json(getSocialThread(db, channel, userId));
  });

  r.post('/assistant/try', async (req, res) => {
    if (!opts.caller) throw new HttpError(400, 'The reply assistant needs a Claude API key (ANTHROPIC_API_KEY) on the server.');
    const { message, channel } = parse(z.object({ message: z.string().min(1).max(1000), channel: z.enum(SOCIAL_CHANNELS).optional() }), req.body);
    try {
      res.json(await trySocial(db, opts.caller, message, channel));
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, `The assistant couldn't answer: ${claudeProblem(err) ?? (err instanceof Error ? err.message : String(err))}`);
    }
  });

  return r;
}
