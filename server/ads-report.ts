// The Monday ads report and overspend alerts, sent to the owner by email and WhatsApp.
//
// Hostinger stops the app when nobody has used it for a few minutes, so nothing can count on
// running at 9:00 sharp: every check sends what is due and hasn't gone out yet (last week's report
// once Monday 9:00 India time has passed; an alert once per ad per week).
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { getSetting, setSetting, type Db } from './db.ts';
import { enqueue } from './whatsapp.ts';
import { adAlerts, marketingOverview, orderEconomics } from './marketing.ts';
import { metaAdsStatus } from './meta-ads.ts';
import type { Sender } from './email.ts';
import { normalizeIndianPhone } from '../shared/orders.ts';
import type { AdReportSettings, AdRow } from '../shared/marketing.ts';

export const REPORT_TEMPLATE = 'kj_ads_weekly_report';
export const ALERT_TEMPLATE = 'kj_ads_alert';

const DEFAULTS: AdReportSettings = { enabled: false, emails: [], phones: [], alerts: true, last_sent_week: null };

export function reportSettings(db: Db): AdReportSettings {
  try {
    return { ...DEFAULTS, ...JSON.parse(getSetting(db, 'ads_report') || '{}') };
  } catch {
    return { ...DEFAULTS };
  }
}

export function saveReportSettings(db: Db, s: Omit<AdReportSettings, 'last_sent_week'>) {
  const phones = s.phones.map((p) => normalizeIndianPhone(p)).filter((p): p is string => !!p);
  setSetting(db, 'ads_report', JSON.stringify({ ...reportSettings(db), ...s, emails: s.emails.map((e) => e.trim().toLowerCase()).filter(Boolean), phones }));
  return reportSettings(db);
}

const IST = 330 * 60_000;
const day = (d: Date) => d.toISOString().slice(0, 10);
const shift = (d: string, n: number) => day(new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000));
const rupees = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
const short = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });

/** This week's Monday (India), and whether 9:00 on it has passed. */
export function reportWeek(now: Date) {
  const ist = new Date(now.getTime() + IST);
  const dow = (ist.getUTCDay() + 6) % 7; // Monday 0
  const monday = shift(day(ist), -dow);
  const due = dow > 0 || ist.getUTCHours() >= 9;
  return { monday, due };
}

export interface WeeklyReport {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  /** For the WhatsApp template: week, spend, orders, cost per order, goal, best, worst, to do. */
  params: string[];
}

const walkAds = (rows: AdRow[], out: AdRow[] = []) => {
  for (const r of rows) {
    if (r.level === 'ad') out.push(r);
    walkAds(r.children, out);
  }
  return out;
};

/** Last week (Monday to Sunday before `monday`) in a few lines. */
export function buildWeeklyReport(db: Db, monday: string, crmUrl: string | null): WeeklyReport {
  const from = shift(monday, -7);
  const to = shift(monday, -1);
  const o = marketingOverview(db, from, to, metaAdsStatus(db, null, []), { today: to });
  const t = o.totals;
  const e = o.economics;
  const ads = walkAds(o.campaigns).filter((a) => a.spend > 0);
  const best = ads.filter((a) => a.store_orders > 0).sort((a, b) => a.spend / a.store_orders - b.spend / b.store_orders)[0];
  const worst = ads.filter((a) => a.verdict?.verdict === 'drop').sort((a, b) => b.spend - a.spend)[0];
  const alerts = [...adAlerts(db, e, to), ...adAlerts(db, e, to, 'google')];
  const cpo = t.store_orders ? t.spend / t.store_orders : null;
  // Google, when it ran: one line beside Meta's figures.
  const g = marketingOverview(db, from, to, metaAdsStatus(db, null, []), { today: to, platform: 'google' }).totals;
  const googleLine = g.spend > 0 ? `${rupees(g.spend)} spent · ${g.store_orders} store orders (${rupees(g.store_revenue)})${g.store_orders ? ` · ${rupees(g.spend / g.store_orders)} per order` : ''}` : null;

  let todo: string;
  if (!t.spend) todo = 'No ads ran last week. Start the next test campaign.';
  else if (alerts.length) todo = `Pause "${alerts[0].name}": ${alerts[0].message}`;
  else if (worst) todo = `Pause "${worst.name}": ${worst.verdict!.reason}`;
  else if (best && best.spend / best.store_orders <= e.target_cpa) todo = `Raise "${best.name}" budget by 20%: it gets orders at ${rupees(best.spend / best.store_orders)} each.`;
  else todo = 'Keep the ads running; too early to judge.';

  const week = `${short(from)} – ${short(to)}`;
  const params = [
    week,
    rupees(t.spend),
    String(t.store_orders),
    cpo == null ? 'no orders yet' : rupees(cpo),
    rupees(e.target_cpa),
    best ? `${best.name} (${rupees(best.spend / best.store_orders)}/order)` : 'none yet',
    worst ? `${worst.name} (${rupees(worst.spend)} spent)` : 'none',
    todo,
  ];

  const lines = [
    `Ads last week (${week})`,
    `Spent ${rupees(t.spend)} · ${t.store_orders} store orders (${rupees(t.store_revenue)}) · ${cpo == null ? 'no orders yet' : `${rupees(cpo)} per order`} · goal ${rupees(e.target_cpa)}`,
    ...(googleLine ? [`Google ads: ${googleLine}`] : []),
    `Best ad: ${params[5]}`,
    `Worst ad: ${params[6]}`,
    ...(alerts.length ? ['', 'Needs attention:', ...alerts.map((a) => `- ${a.name}: ${a.message}`)] : []),
    '',
    `To do: ${todo}`,
    ...(crmUrl ? ['', `Details: ${crmUrl}/marketing`] : []),
  ];
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:22px;color:#171717;max-width:560px">
<h2 style="font-size:18px;margin:0 0 12px">Ads last week <span style="color:#737373;font-weight:400">(${esc(week)})</span></h2>
<table style="border-collapse:collapse;margin-bottom:16px">
${[
  ['Spent', rupees(t.spend)],
  ['Store orders', `${t.store_orders} (${rupees(t.store_revenue)})`],
  ['Cost per order', `${cpo == null ? 'no orders yet' : rupees(cpo)} (goal ${rupees(e.target_cpa)}, break-even ${e.break_even_cpa == null ? 'unknown' : rupees(e.break_even_cpa)})`],
  ...(googleLine ? [['Google ads', googleLine]] : []),
  ['Best ad', params[5]],
  ['Worst ad', params[6]],
]
  .map(([k, v]) => `<tr><td style="padding:4px 16px 4px 0;color:#737373">${esc(k)}</td><td style="padding:4px 0">${esc(v)}</td></tr>`)
  .join('\n')}
</table>
${alerts.length ? `<p style="margin:0 0 4px;font-weight:600;color:#b9121b">Needs attention</p><ul style="margin:0 0 16px;padding-left:20px">${alerts.map((a) => `<li>${esc(a.name)}: ${esc(a.message)}</li>`).join('')}</ul>` : ''}
<p style="margin:0 0 16px"><strong>To do:</strong> ${esc(todo)}</p>
${crmUrl ? `<p style="margin:0"><a href="${esc(crmUrl)}/marketing" style="color:#b9121b">Open the Ads page</a></p>` : ''}
</div>`;
  return { from, to, subject: `Ads last week: ${rupees(t.spend)} spent, ${t.store_orders} orders`, text: lines.join('\n'), html, params };
}

export interface ReportDeps {
  sender: Sender | null;
  crmUrl: string | null;
}

/** Sends the report to everyone on the list. Returns what went where. */
export async function sendReport(db: Db, r: WeeklyReport, deps: ReportDeps, key: string) {
  const s = reportSettings(db);
  const sent: string[] = [];
  for (const to of s.emails) {
    if (!deps.sender) break;
    await deps.sender({ to, subject: r.subject, html: r.html, text: r.text, idempotencyKey: `ads-report:${key}:${to}` });
    sent.push(to);
  }
  for (const phone of s.phones) {
    const id = enqueue(db, { event: 'ads_report', phone, idem: `ads-report:${key}:${phone}`, automation: null, force: true, template: REPORT_TEMPLATE, params: r.params });
    if (id) sent.push(phone);
  }
  return sent;
}

/** Overspend alerts not sent in the last 7 days, to the same people. */
export async function sendNewAlerts(db: Db, deps: ReportDeps, now = new Date()) {
  const s = reportSettings(db);
  if (!s.enabled || !s.alerts || (!s.emails.length && !s.phones.length)) return 0;
  const today = day(new Date(now.getTime() + IST));
  const econ = orderEconomics(db, today);
  const alerts = [...adAlerts(db, econ, today), ...adAlerts(db, econ, today, 'google')];
  let sentAlerts: Record<string, string> = {};
  try {
    sentAlerts = JSON.parse(getSetting(db, 'ads_alerts_sent') || '{}');
  } catch {
    sentAlerts = {};
  }
  let n = 0;
  for (const a of alerts) {
    const k = `${a.ad_id}:${a.kind}`;
    if (sentAlerts[k] && sentAlerts[k] > shift(today, -7)) continue;
    const text = `Ad alert: "${a.name}" (${a.campaign}). ${a.message} Consider pausing it in Ads Manager.${deps.crmUrl ? `\n\n${deps.crmUrl}/marketing` : ''}`;
    for (const to of s.emails)
      if (deps.sender)
        await deps.sender({ to, subject: `Ad alert: ${a.name}`, text, html: `<p style="font-family:Arial,sans-serif;font-size:15px;line-height:22px">${text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>')}</p>`, idempotencyKey: `ads-alert:${k}:${today}:${to}` });
    for (const phone of s.phones)
      enqueue(db, { event: 'ads_alert', phone, idem: `ads-alert:${k}:${today}:${phone}`, automation: null, force: true, template: ALERT_TEMPLATE, params: [a.name, a.message, deps.crmUrl ? `${deps.crmUrl}/marketing` : 'the CRM'] });
    sentAlerts[k] = today;
    n++;
  }
  if (n) setSetting(db, 'ads_alerts_sent', JSON.stringify(sentAlerts));
  return n;
}

/** Sends last week's report if it's due and hasn't gone out, then any new alerts. */
export async function runAdsReport(db: Db, deps: ReportDeps, now = new Date()) {
  const s = reportSettings(db);
  if (!s.enabled || (!s.emails.length && !s.phones.length)) return null;
  const { monday, due } = reportWeek(now);
  let sent: string[] | null = null;
  // Only report on weeks with any ad data at all (not before the ads were connected).
  if (due && s.last_sent_week !== monday && db.prepare("SELECT 1 FROM ad_objects WHERE platform = 'meta' LIMIT 1").get()) {
    sent = await sendReport(db, buildWeeklyReport(db, monday, deps.crmUrl), deps, monday);
    setSetting(db, 'ads_report', JSON.stringify({ ...reportSettings(db), last_sent_week: monday }));
    console.log(`Weekly ads report sent to ${sent.length} recipient(s).`);
  }
  await sendNewAlerts(db, deps, now);
  return sent;
}

let running = false;
export function scheduleAdsReport(db: Db, deps: ReportDeps) {
  jobScheduled(db, 'Ads report', 15);
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await runAdsReport(db, deps);
      jobOk(db, 'Ads report');
    } catch (err) {
      jobFailed(db, 'Ads report', err);
      console.error('Ads report failed:', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  setTimeout(run, 90_000).unref?.();
  setInterval(run, 15 * 60_000).unref?.();
}
