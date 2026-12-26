// The chat menu bot's settings: its words, the team's hours, and whether it is on for each channel.
// Kept apart from the bot itself so the WhatsApp and shop code can ask "is the bot on?" without loops.
import { getSetting, setSetting, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { DEFAULT_BOT_CONTENT, type BotChannel, type BotContent, type BotFaq } from '../shared/bot.ts';

export function botContent(db: Db): BotContent {
  const raw = getSetting(db, 'bot_content');
  if (!raw) return DEFAULT_BOT_CONTENT;
  try {
    return { ...DEFAULT_BOT_CONTENT, ...(JSON.parse(raw) as Partial<BotContent>) };
  } catch {
    return DEFAULT_BOT_CONTENT;
  }
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

export function saveBotContent(db: Db, c: Partial<BotContent>) {
  const next = { ...botContent(db), ...c };
  if (!next.welcome.includes('{link}')) throw new HttpError(400, 'Keep {link} in the welcome message: it becomes the shop link.');
  if (!TIME.test(next.hours.start) || !TIME.test(next.hours.end) || next.hours.start >= next.hours.end)
    throw new HttpError(400, 'Give the hours as start and end times, like 09:00 and 17:00.');
  next.hours.days = [...new Set(next.hours.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort();
  const ids = new Set<string>();
  next.faqs = next.faqs
    .map((f): BotFaq => ({ id: f.id || Math.random().toString(36).slice(2, 8), question: f.question.trim(), answer: f.answer.trim(), keywords: f.keywords.trim() }))
    .filter((f) => f.question && f.answer && !ids.has(f.id) && ids.add(f.id));
  if (next.faqs.length > 24) throw new HttpError(400, 'Up to 24 questions: the menu shows them 8 at a time.');
  if (next.faqs.some((f) => f.question.length > 20)) throw new HttpError(400, 'Keep each question to 20 characters, so it fits on a button.');
  setSetting(db, 'bot_content', JSON.stringify(next));
  return next;
}

/** WhatsApp: the "Chat menu" automation. Instagram and Facebook: the menu switch in their settings. */
export function botOn(db: Db, channel: BotChannel) {
  if (channel === 'whatsapp') return getSetting(db, 'wa_auto_menu_bot') !== '0';
  const v = getSetting(db, 'social_bot_on');
  return v == null ? true : v === '1';
}

// ---------- the team's hours (India time) ----------

const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function istParts(now: Date) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const get = (t: string) => p.find((x) => x.type === t)?.value ?? '';
  return { day: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday')), time: `${get('hour')}:${get('minute')}` };
}

export function teamOpen(db: Db, now = new Date()) {
  const h = botContent(db).hours;
  const { day, time } = istParts(now);
  return h.days.includes(day) && time >= h.start && time < h.end;
}

const clock = (t: string) => {
  const [h, m] = t.split(':').map(Number);
  return `${h % 12 || 12}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'am' : 'pm'}`;
};

/** "Monday to Saturday, 9 am to 5 pm". */
export function hoursText(db: Db) {
  const h = botContent(db).hours;
  const d = h.days;
  const run = d.length > 2 && d.every((x, i) => i === 0 || x === d[i - 1] + 1);
  const days = !d.length ? 'No days set' : run ? `${DAY_NAMES[d[0]]} to ${DAY_NAMES[d.at(-1)!]}` : d.map((x) => DAY_NAMES[x]).join(', ');
  return `${days}, ${clock(h.start)} to ${clock(h.end)}`;
}

export const closeText = (db: Db) => clock(botContent(db).hours.end);
