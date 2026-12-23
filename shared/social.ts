// Instagram and Facebook Messenger chats: shared between the server and the app.

export const SOCIAL_CHANNELS = ['instagram', 'facebook'] as const;
export type SocialChannel = (typeof SOCIAL_CHANNELS)[number];
export const SOCIAL_CHANNEL_LABELS: Record<SocialChannel, string> = { instagram: 'Instagram', facebook: 'Facebook' };

/** Instagram and Messenger let a business reply freely for 24 hours after the customer's last message. */
export const SOCIAL_REPLY_HOURS = 24;

/** The longest message each channel takes. */
export const SOCIAL_MAX_TEXT: Record<SocialChannel, number> = { instagram: 1000, facebook: 2000 };

export interface SocialSettings {
  /** Send the shop link as the first message to someone new. */
  welcome_on: boolean;
  /** The chat menu answers with buttons (without Claude). */
  bot_on: boolean;
  /** Claude answers questions after the welcome. */
  ai_on: boolean;
  instagram_on: boolean;
  facebook_on: boolean;
  /** The shop's address; the app adds tags so website orders show they came from a DM. */
  shop_url: string;
  /** The first message. {name} becomes the customer's first name, {link} the shop link. */
  welcome_text: string;
}

export type SocialOutcome = 'replied' | 'handoff' | 'none' | 'error' | 'capped';

export interface SocialRun {
  channel: SocialChannel;
  user_id: string;
  name: string;
  outcome: SocialOutcome;
  reply: string | null;
  reason: string | null;
  created_at: string;
}

export interface SocialStatus {
  page_id: string | null;
  page_name: string | null;
  instagram_id: string | null;
  instagram_name: string | null;
  /** Server settings still missing (Meta token, app id/secret, public address). */
  missing: string[];
  /** Why automatic replies can't run (no app password), or null. */
  blocked: string | null;
  ai_ready: boolean;
  webhook_url: string | null;
  last_webhook_at: string | null;
  connected_at: string | null;
  /** The last press of Connect: each step Meta was asked to do, and why it refused. */
  connect: { at: string; steps: SocialConnectStep[] } | null;
  settings: SocialSettings;
  contact: { phone: string; email: string };
  counts: { unread: number; needs_team: number; failed_24h: number };
  log: SocialRun[];
}

export interface SocialChat {
  channel: SocialChannel;
  user_id: string;
  name: string;
  preview: string;
  last_at: string;
  unread: number;
  /** Why the team should look, or null. */
  needs_team: string | null;
}

export type SocialKind = 'customer' | 'welcome' | 'bot' | 'ai' | 'contact' | 'team';
export const SOCIAL_KIND_LABELS: Record<SocialKind, string | null> = {
  customer: null,
  welcome: 'Shop link',
  bot: 'Chat menu',
  ai: 'Assistant',
  contact: 'Contact details',
  team: 'Team',
};

export interface SocialMessage {
  id: number;
  direction: 'in' | 'out';
  kind: SocialKind;
  text: string | null;
  attachment: string | null;
  attachment_url: string | null;
  status: 'received' | 'queued' | 'sent' | 'failed';
  error: string | null;
  at: string;
}

export interface SocialThread {
  channel: SocialChannel;
  user_id: string;
  name: string;
  username: string | null;
  messages: SocialMessage[];
  /** Replies are allowed until then; null when they never wrote. */
  window_until: string | null;
}

export interface SocialTry {
  reply: string;
  action: 'reply' | 'handoff' | 'contact' | 'none';
  handoff_reason: string | null;
}

export interface SocialConnectStep {
  key: 'page_webhook' | 'instagram_webhook' | 'page_link';
  ok: boolean;
  error: string | null;
  hint: string | null;
}
