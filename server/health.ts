// Notices when something quietly stops: background jobs that no longer succeed, feeds that have gone
// silent, and data gaps that would make the figures wrong. New problems go in the error log and are
// emailed once to the people on the weekly report; they clear themselves when fixed.
// (A server that is down altogether can't report itself: use an outside uptime check for that.)
import { getSetting, setSetting, type Db } from './db.ts';
import { logError } from './error-log.ts';
import { reportSettings } from './ads-report.ts';
import { sold } from './sold.ts';
import type { Sender } from './email.ts';
import type { HealthProblem, HealthReport, JobState } from '../shared/health.ts';

const MIN = 60_000;
const DAY = 86_400_000;

// ---------- jobs ----------

/** At each start: nothing is scheduled until its schedule function says so. */
export const resetJobs = (db: Db) => db.exec('UPDATE job_runs SET active = 0');

export function jobScheduled(db: Db, job: string, everyMinutes: number, now = new Date()) {
  db.prepare(
    `INSERT INTO job_runs (job, every_minutes, since) VALUES (?, ?, ?)
     ON CONFLICT(job) DO UPDATE SET every_minutes = excluded.every_minutes, since = excluded.since, active = 1`,
  ).run(job, everyMinutes, now.toISOString());
}

export function jobOk(db: Db, job: string, now = new Date()) {
  db.prepare('UPDATE job_runs SET last_ok_at = ?, fails = 0, last_error = NULL WHERE job = ?').run(now.toISOString(), job);
}

export function jobFailed(db: Db, job: string, error: unknown, now = new Date()) {
  const message = error instanceof Error ? error.message : String(error);
  db.prepare('UPDATE job_runs SET fails = fails + 1, last_error = ?, last_error_at = ? WHERE job = ?').run(message.slice(0, 500), now.toISOString(), job);
}

export function jobStates(db: Db, now = new Date()): JobState[] {
  const rows = db.prepare('SELECT * FROM job_runs WHERE active = 1 ORDER BY job').all() as unknown as (JobState & { since: string })[];
  return rows.map((r) => {
    // Silent for three turns (and at least 45 minutes), counting from the last start at the earliest.
    const limit = Math.max(r.every_minutes * 3, 45) * MIN;
    const from = Math.max(Date.parse(r.since), r.last_ok_at ? Date.parse(r.last_ok_at) : 0);
    return { job: r.job, every_minutes: r.every_minutes, last_ok_at: r.last_ok_at, last_error: r.last_error, fails: r.fails, stopped: r.fails >= 3 || now.getTime() - from > limit };
  });
}

// ---------- feeds and data ----------

function dataProblems(db: Db, now: Date): HealthProblem[] {
  const out: HealthProblem[] = [];
  const add = (id: string, kind: HealthProblem['kind'], title: string, detail: string, link: string | null) => out.push({ id, kind, title, detail, link });
  const one = <T>(sql: string, ...p: (string | number)[]) => db.prepare(sql).get(...p) as T;
  const ago = (days: number) => new Date(now.getTime() - days * DAY).toISOString();

  // Website orders: silent for much longer than usual.
  const last = one<{ at: string | null; n: number }>(
    "SELECT MAX(placed_at) at, SUM(placed_at >= ?) n FROM orders WHERE channel = 'website'",
    ago(30),
  );
  if (last.at && (last.n ?? 0) >= 15 && now.getTime() - Date.parse(last.at) > 3 * DAY)
    add('feed:orders', 'stopped', 'No website orders for days', `The last one came on ${last.at.slice(0, 10)}. Check the store and its connection.`, '/orders');

  const waiting = one<{ n: number }>(
    "SELECT COUNT(*) n FROM orders WHERE history_only = 0 AND stage = 'shipped' AND (awb IS NULL OR awb = '') AND shipped_at BETWEEN ? AND ?",
    ago(14),
    ago(2),
  ).n;
  if (waiting >= 3) add('feed:awb', 'stopped', 'Tracking numbers are not arriving', `${waiting} parcels shipped over 2 days ago have no AWB, so those customers have not been sent tracking.`, '/orders');

  for (const [platform, name] of [['meta', 'Meta'], ['google', 'Google']] as const) {
    const d = one<{ last: string | null; n: number }>('SELECT MAX(date) last, COUNT(DISTINCT date) n FROM ad_daily WHERE platform = ? AND date >= ?', platform, ago(14).slice(0, 10));
    if (d.last && d.n >= 5 && now.getTime() - Date.parse(`${d.last}T00:00:00Z`) > 4 * DAY)
      add(`feed:ads:${platform}`, 'stopped', `${name} ad figures have stopped`, `Nothing after ${d.last}. Either the ads are off or the connection has lapsed.`, '/marketing');
  }

  const unmatched = one<{ n: number; skus: string | null }>(
    `SELECT COUNT(*) n, GROUP_CONCAT(DISTINCT i.name) skus FROM order_items i JOIN orders o ON o.id = i.order_id
     WHERE i.item_id IS NULL AND o.history_only = 0 AND o.stage != 'cancelled' AND o.placed_at >= ?`,
    ago(30),
  );
  if (unmatched.n) add('data:sku', 'data', 'Products sold that Inventory does not know', `${unmatched.n} order lines in 30 days: ${(unmatched.skus ?? '').slice(0, 200)}. Give the store product the same SKU as the Inventory item.`, '/inventory');

  const uncosted = one<{ n: number; names: string | null }>(
    `SELECT COUNT(DISTINCT m.item_id) n, GROUP_CONCAT(DISTINCT t.name) names FROM stock_movements m JOIN items t ON t.id = m.item_id
     WHERE m.reason = 'order' AND m.change < 0 AND COALESCE(m.unit_cost, 0) <= 0 AND m.created_at >= ?`,
    ago(30),
  );
  if (uncosted.n) add('data:cost', 'data', 'Stock with no cost', `${(uncosted.names ?? '').slice(0, 200)}: shipped from lots with no cost, so profit is estimated. Enter costs on purchases or opening stock.`, '/inventory');

  const attr = one<{ n: number; unknown: number }>(
    `SELECT COUNT(*) n, SUM(COALESCE(attr_channel, 'unknown') = 'unknown') unknown FROM orders WHERE channel = 'website' AND history_only = 0 AND ${sold()} AND placed_at >= ?`,
    ago(30),
  );
  if (attr.n >= 10 && attr.unknown / attr.n > 0.5)
    add('data:attribution', 'data', 'Most orders have no source', `${attr.unknown} of ${attr.n} website orders don't say where the buyer came from. Check WooCommerce order attribution is on.`, '/marketing');

  return out;
}

export function healthReport(db: Db, now = new Date()): HealthReport {
  const jobs = jobStates(db, now);
  const stopped: HealthProblem[] = jobs
    .filter((j) => j.stopped)
    .map((j) => ({
      id: `job:${j.job}`,
      kind: 'stopped',
      title: `${j.job} has stopped working`,
      detail: [j.last_ok_at ? `Last worked ${j.last_ok_at.slice(0, 16).replace('T', ' ')} UTC.` : 'It has not worked since the last start.', j.last_error].filter(Boolean).join(' '),
      link: '/errors',
    }));
  return { problems: [...stopped, ...dataProblems(db, now)], jobs };
}

const AREA = 'Feeds & jobs';

/** Logs and emails what is newly wrong; marks fixed what has cleared. */
export async function runHealthCheck(db: Db, deps: { sender: Sender | null; crmUrl: string | null }, now = new Date()) {
  const { problems } = healthReport(db, now);
  let known: Record<string, string> = {};
  try {
    known = JSON.parse(getSetting(db, 'health_alerted') || '{}');
  } catch {
    known = {};
  }
  const fresh = problems.filter((p) => !known[p.id]);
  for (const p of fresh) logError(db, { area: AREA, title: p.title, message: p.detail, link: p.link }, now);
  for (const [id, title] of Object.entries(known))
    if (!problems.some((p) => p.id === id))
      db.prepare('UPDATE error_log SET resolved_at = ? WHERE area = ? AND title = ? AND resolved_at IS NULL').run(now.toISOString(), AREA, title);
  setSetting(db, 'health_alerted', JSON.stringify(Object.fromEntries(problems.map((p) => [p.id, p.title]))));

  const urgent = fresh.filter((p) => p.kind === 'stopped');
  if (urgent.length && deps.sender) {
    const text = `${urgent.map((p) => `- ${p.title}: ${p.detail}`).join('\n')}${deps.crmUrl ? `\n\n${deps.crmUrl}/errors` : ''}`;
    for (const to of reportSettings(db).emails)
      await deps.sender({
        to,
        subject: `Kochin Jerky CRM: ${urgent[0].title}${urgent.length > 1 ? ` and ${urgent.length - 1} more` : ''}`,
        text,
        html: `<p style="font-family:Arial,sans-serif;font-size:15px;line-height:22px">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`,
        idempotencyKey: `health:${now.toISOString().slice(0, 10)}:${urgent.map((p) => p.id).join(',')}:${to}`.slice(0, 250),
      });
  }
  return fresh;
}

export function scheduleHealthCheck(db: Db, deps: { sender: Sender | null; crmUrl: string | null }) {
  const run = () => void runHealthCheck(db, deps).catch((err) => console.error('Health check failed:', err instanceof Error ? err.message : err));
  setTimeout(run, 5 * 60_000).unref();
  setInterval(run, 15 * 60_000).unref();
}
