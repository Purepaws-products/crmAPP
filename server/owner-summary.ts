// The morning summary on WhatsApp (and email) to the owner, once a day after 8:00 India time:
// yesterday's orders, packs to make today, orders missing an AWB, ad money running low, raw
// materials running out, and open items in the Error log.
//
// It goes to the people on the ads report list (Ads → Weekly report). Hostinger stops the app when
// nobody uses it, so every check sends today's summary if it hasn't gone out yet. The same check
// queues the B2B invoice reminders that are due.
import { healthReport, jobFailed, jobOk, jobScheduled } from './health.ts';
import { competitorChanges } from './competitors.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import { enqueue, rupees } from './whatsapp.ts';
import { reportSettings } from './ads-report.ts';
import { packingList } from './packing.ts';
import { materialForecast } from './material-forecast.ts';
import { invoicesDue, runInvoiceReminders } from './b2b.ts';
import { balanceLevel, type AdBalance } from '../shared/ad-balance.ts';
import type { Sender } from './email.ts';
import type { OwnerSummary } from '../shared/owner-summary.ts';
import { packingSummary } from '../shared/packing.ts';

export const SUMMARY_TEMPLATE = 'kj_morning_summary';
const IST = 330 * 60_000;
const istDay = (d: Date) => new Date(d.getTime() + IST).toISOString().slice(0, 10);
const shift = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export const summaryOn = (db: Db) => getSetting(db, 'owner_summary_on') === '1';
export const setSummaryOn = (db: Db, on: boolean) => setSetting(db, 'owner_summary_on', on ? '1' : '0');

export interface SummaryDeps {
  sender: Sender | null;
  crmUrl: string | null;
  /** Money left in the ad accounts (cached; reads the platforms at most every 30 minutes). */
  balances: () => Promise<AdBalance[]>;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Template variables can't hold new lines or long runs of spaces. */
const flat = (s: string) => s.replace(/\s*\n+\s*/g, '; ').replace(/\s{2,}/g, ' ').trim().slice(0, 300) || 'none';

export async function buildSummary(db: Db, balances: AdBalance[], now = new Date()): Promise<OwnerSummary> {
  const today = istDay(now);
  const yday = shift(today, -1);
  const y = db
    .prepare(
      `SELECT COUNT(*) n, COALESCE(SUM(total), 0) value,
              SUM(CASE WHEN payment_status = 'pending' THEN 1 ELSE 0 END) waiting
       FROM orders WHERE history_only = 0 AND stage != 'cancelled' AND date(placed_at, '+330 minutes') = ?`,
    )
    .get(yday) as { n: number; value: number; waiting: number | null };
  const yesterday = y.n
    ? `${plural(y.n, 'order')}, ${rupees(y.value)}${y.waiting ? ` (${y.waiting} waiting for payment)` : ''}`
    : 'no orders';

  const pack = packingSummary(packingList(db));
  const rows = pack.groups.flatMap((g) => g.rows);
  const make = rows.reduce((a, r) => a + (r.make ?? 0), 0);
  const top = [...rows].sort((a, b) => b.quantity - a.quantity).slice(0, 3).map((r) => `${r.quantity} ${r.name}`);
  const toPack = pack.todo.length
    ? `${plural(pack.todo.length, 'order')}, ${plural(pack.packs, 'pack')}${top.length ? ` (${top.join(', ')}${rows.length > 3 ? '…' : ''})` : ''}${make ? `; ${make} still to make` : ''}`
    : 'nothing waiting';

  const noAwb = db
    .prepare("SELECT number FROM orders WHERE history_only = 0 AND stage = 'shipped' AND (awb IS NULL OR awb = '') ORDER BY shipped_at")
    .all() as { number: string }[];
  const missingAwb = noAwb.length ? `${noAwb.length}: ${noAwb.slice(0, 5).map((o) => o.number).join(', ')}${noAwb.length > 5 ? '…' : ''}` : 'none';

  const ads = balances
    .filter((b) => b.connected)
    .map((b) => {
      const level = balanceLevel(b);
      const name = b.platform === 'meta' ? 'Meta' : 'Google';
      if (b.left == null) return null;
      const days = b.days_left != null ? `, about ${Math.floor(b.days_left)} days` : '';
      return level === 'empty' || level === 'low' || level === 'soon' ? `${name} ${rupees(b.left)} left${days}: add funds` : `${name} ${rupees(b.left)} left${days}`;
    })
    .filter(Boolean)
    .join('; ');

  const f = materialForecast(db, now);
  const short = f.lines.filter((l) => l.status === 'out' || l.status === 'order_now');
  const materials = short.length
    ? short.slice(0, 4).map((l) => `${l.name} (${l.status === 'out' ? 'out' : `${l.days_left} days left`})`).join(', ') + (short.length > 4 ? '…' : '')
    : 'all fine';

  const overdue = invoicesDue(db, null, now).filter((d) => d.days_overdue > 0);
  const errors = (db.prepare('SELECT COUNT(*) n FROM error_log WHERE resolved_at IS NULL').get() as { n: number }).n;
  const unanswered = (db.prepare('SELECT COUNT(*) n FROM bot_unanswered WHERE done_at IS NULL').get() as { n: number }).n;
  const attention = [
    errors ? `${plural(errors, 'error')} in the Error log` : null,
    overdue.length ? `${plural(overdue.length, 'shop invoice')} overdue (${rupees(overdue.reduce((a, d) => a + d.owed, 0))})` : null,
    unanswered ? `${plural(unanswered, 'chat question')} the menu couldn't answer` : null,
  ]
    .filter(Boolean)
    .join('; ');

  const parts = { yesterday, to_pack: toPack, missing_awb: missingAwb, ads: ads || 'not connected', materials, attention: attention || 'nothing' };
  const text = [
    `Good morning! Kochin Jerky, ${new Date(`${today}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' })}`,
    '',
    `Yesterday: ${parts.yesterday}`,
    `To pack: ${parts.to_pack}`,
    `Shipped without an AWB: ${parts.missing_awb}`,
    `Ad money: ${parts.ads}`,
    `Raw materials: ${parts.materials}`,
    `Needs a look: ${parts.attention}`,
  ].join('\n');
  return {
    day: today,
    ...parts,
    text,
    params: [parts.yesterday, parts.to_pack, parts.missing_awb, parts.ads, parts.materials, parts.attention].map(flat),
  };
}

/** Sends today's summary if it is past 8:00 India time and it hasn't gone out. */
export async function runSummary(db: Db, deps: SummaryDeps, now = new Date(), force = false) {
  const s = reportSettings(db);
  if (!force && !summaryOn(db)) return null;
  if (!s.phones.length && !s.emails.length) return null;
  const today = istDay(now);
  const hour = new Date(now.getTime() + IST).getUTCHours();
  if (!force && (hour < 8 || getSetting(db, 'owner_summary_last') === today)) return null;
  const sum = await buildSummary(db, await deps.balances().catch(() => []), now);
  const key = force ? `${today}:${now.getTime()}` : today;
  for (const phone of s.phones)
    enqueue(db, { event: 'owner_summary', phone, idem: `summary:${key}:${phone}`, automation: null, force: true, template: SUMMARY_TEMPLATE, params: sum.params });
  if (deps.sender)
    for (const to of s.emails)
      await deps.sender({
        to,
        subject: `Kochin Jerky this morning: ${sum.yesterday}`,
        text: `${sum.text}${stoppedLine(db)}${deps.crmUrl ? `\n\n${deps.crmUrl}/home` : ''}`,
        html: `<p style="font-family:Arial,sans-serif;font-size:15px;line-height:22px">${(sum.text + stoppedLine(db)).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`,
        idempotencyKey: `summary:${key}:${to}`,
      });
  if (!force) setSetting(db, 'owner_summary_last', today);
  return sum;
}

/** A line for the morning email when something has stopped. */
const stoppedLine = (db: Db) => {
  const stopped = healthReport(db).problems.filter((p) => p.kind === 'stopped');
  const rivals = competitorChanges(db).slice(0, 5);
  return (stopped.length ? `\nNeeds attention: ${stopped.map((p) => p.title).join('; ')}` : '') + (rivals.length ? `\nCompetitors: ${rivals.join('; ')}` : '');
};

let running = false;
export function scheduleSummary(db: Db, deps: SummaryDeps) {
  jobScheduled(db, 'Morning summary', 15);
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runSummary(db, deps);
      runInvoiceReminders(db);
      jobOk(db, 'Morning summary');
    } catch (err) {
      jobFailed(db, 'Morning summary', err);
      console.error('Morning summary failed:', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  setTimeout(run, 2 * 60_000).unref?.();
  setInterval(run, 15 * 60_000).unref?.();
}
