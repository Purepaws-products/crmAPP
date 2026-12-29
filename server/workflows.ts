// Workflows: automated email sequences that re-engage quiet customers and leads.
//
// How a run works (every 15 minutes, or from "Run now"):
//  1. End sequences early for anyone who ordered again (a reactivation), unsubscribed or was marked lost.
//  2. Enrol everyone who now matches an active workflow's rules: right audience, an email address,
//     not unsubscribed, not lost, quiet for at least `inactive_days`, and not already in a sequence.
//     Someone can re-enter the same workflow only after ordering again and going quiet again.
//  3. Send the emails that are due, inside the sending hours and under the daily limit. Each email
//     carries an idempotency key, so a retry after a crash can never send it twice.
import { jobFailed, jobOk, jobScheduled } from './health.ts';
import { getSetting, setSetting, transaction, type Db } from './db.ts';
import { addActivity } from './repository.ts';
import {
  DEFAULT_ADDRESS,
  DEFAULT_BRAND,
  greetingName,
  inSendWindow,
  renderEmail,
  SendError,
  unsubscribeToken,
  withTracking,
  type EmailConfig,
  type Sender,
} from './email.ts';
import type {
  EmailSend,
  EmailStatus,
  EnrollmentStatus,
  Workflow,
  WorkflowAudience,
  WorkflowDetail,
  WorkflowEnrollment,
  WorkflowInput,
  WorkflowStats,
  WorkflowStatus,
  WorkflowStep,
} from '../shared/domain.ts';

const DAY = 86_400_000;
const iso = (d: Date) => d.toISOString();
const addDays = (d: Date, days: number) => new Date(d.getTime() + days * DAY);

// When someone was last active: their latest order, else when they became a customer, else when added.
const LAST_ACTIVE = 'COALESCE(l.last_order_at, l.closed_at, l.created_at)';

const AUDIENCE_SQL: Record<WorkflowAudience, string> = {
  customers: "(l.orders_count > 0 OR l.stage = 'won')",
  leads: "(l.orders_count = 0 AND l.stage <> 'won')",
  everyone: '1 = 1',
};

// ---------- workflows ----------

interface WorkflowRow {
  id: number;
  name: string;
  description: string | null;
  audience: WorkflowAudience;
  inactive_days: number;
  status: WorkflowStatus;
  created_at: string;
  updated_at: string;
}

function getSteps(db: Db, workflowId: number): WorkflowStep[] {
  return db
    .prepare(
      'SELECT position, delay_days, subject, body, button_label FROM workflow_steps WHERE workflow_id = ? ORDER BY position',
    )
    .all(workflowId) as unknown as WorkflowStep[];
}

function eligibleIds(db: Db, wf: Pick<WorkflowRow, 'id' | 'audience' | 'inactive_days'>, now: Date): number[] {
  const rows = db
    .prepare(
      `SELECT l.id FROM leads l
       WHERE ${AUDIENCE_SQL[wf.audience] ?? '0'}
         AND l.stage <> 'lost'
         AND l.id NOT IN (SELECT lead_id FROM prospects WHERE lead_id IS NOT NULL)
         AND l.email_opt_out_at IS NULL
         AND l.email LIKE '%_@_%._%'
         AND julianday(?) - julianday(${LAST_ACTIVE}) >= ?
         AND NOT EXISTS (SELECT 1 FROM workflow_enrollments e WHERE e.lead_id = l.id AND e.status = 'active')
         AND NOT EXISTS (
           SELECT 1 FROM workflow_enrollments e
           WHERE e.lead_id = l.id AND e.workflow_id = ? AND julianday(e.enrolled_at) >= julianday(${LAST_ACTIVE})
         )
       ORDER BY ${LAST_ACTIVE} DESC`,
    )
    .all(iso(now), wf.inactive_days, wf.id) as { id: number }[];
  return rows.map((r) => r.id);
}

function statsFor(db: Db, wf: WorkflowRow, now: Date): WorkflowStats {
  const stats: WorkflowStats = { waiting: 0, active: 0, completed: 0, ordered: 0, unsubscribed: 0, sent: 0, failed: 0 };
  const byStatus = db
    .prepare('SELECT status, COUNT(*) AS n FROM workflow_enrollments WHERE workflow_id = ? GROUP BY status')
    .all(wf.id) as { status: EnrollmentStatus; n: number }[];
  for (const r of byStatus) if (r.status in stats) stats[r.status as keyof WorkflowStats] = r.n;
  const sends = db
    .prepare("SELECT status, COUNT(*) AS n FROM email_sends WHERE workflow_id = ? AND status IN ('sent','failed') GROUP BY status")
    .all(wf.id) as { status: 'sent' | 'failed'; n: number }[];
  for (const r of sends) stats[r.status] = r.n;
  stats.waiting = eligibleIds(db, wf, now).length;
  return stats;
}

const toWorkflow = (db: Db, row: WorkflowRow, now: Date): Workflow => ({
  ...row,
  steps: getSteps(db, row.id),
  stats: statsFor(db, row, now),
});

export function listWorkflows(db: Db, now = new Date()): Workflow[] {
  const rows = db.prepare('SELECT * FROM workflows ORDER BY created_at, id').all() as unknown as WorkflowRow[];
  return rows.map((r) => toWorkflow(db, r, now));
}

function getRow(db: Db, id: number) {
  return db.prepare('SELECT * FROM workflows WHERE id = ?').get(id) as WorkflowRow | undefined;
}

export function getWorkflow(db: Db, id: number, now = new Date()): Workflow | null {
  const row = getRow(db, id);
  return row ? toWorkflow(db, row, now) : null;
}

export function getWorkflowDetail(db: Db, id: number, now = new Date()): WorkflowDetail | null {
  const wf = getWorkflow(db, id, now);
  if (!wf) return null;
  const enrollments = db
    .prepare(
      `SELECT e.id, e.lead_id, TRIM(l.first_name || ' ' || l.last_name) AS lead_name, l.email, e.status,
              e.next_step, e.next_send_at, e.enrolled_at, e.ended_at
       FROM workflow_enrollments e JOIN leads l ON l.id = e.lead_id
       WHERE e.workflow_id = ?
       ORDER BY CASE e.status WHEN 'active' THEN 0 ELSE 1 END, COALESCE(e.next_send_at, e.ended_at) , e.id DESC
       LIMIT 500`,
    )
    .all(id) as unknown as WorkflowEnrollment[];
  const sends = db
    .prepare(
      `SELECT s.id, s.lead_id, TRIM(l.first_name || ' ' || l.last_name) AS lead_name, s.to_email, s.subject,
              s.step_position, s.status, s.error, s.sent_at
       FROM email_sends s LEFT JOIN leads l ON l.id = s.lead_id
       WHERE s.workflow_id = ? ORDER BY s.sent_at DESC, s.id DESC LIMIT 50`,
    )
    .all(id) as unknown as EmailSend[];
  return { ...wf, enrollments, sends };
}

function writeSteps(db: Db, workflowId: number, steps: WorkflowInput['steps']) {
  db.prepare('DELETE FROM workflow_steps WHERE workflow_id = ?').run(workflowId);
  const insert = db.prepare(
    'INSERT INTO workflow_steps (workflow_id, position, delay_days, subject, body, button_label) VALUES (?, ?, ?, ?, ?, ?)',
  );
  steps.forEach((s, i) => insert.run(workflowId, i, s.delay_days, s.subject, s.body, s.button_label || null));
}

export function createWorkflow(db: Db, input: WorkflowInput, status: WorkflowStatus = 'paused'): Workflow {
  const now = new Date();
  const id = transaction(db, () => {
    const r = db
      .prepare(
        `INSERT INTO workflows (name, description, audience, inactive_days, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.name, input.description, input.audience, input.inactive_days, status, iso(now), iso(now));
    const newId = Number(r.lastInsertRowid);
    writeSteps(db, newId, input.steps);
    return newId;
  });
  return getWorkflow(db, id, now)!;
}

/**
 * Updates the rules and replaces the emails. People already in the sequence keep their place:
 * their next email is whichever now sits at that position.
 */
export function updateWorkflow(db: Db, id: number, input: WorkflowInput): Workflow | null {
  if (!getRow(db, id)) return null;
  const now = new Date();
  transaction(db, () => {
    db.prepare(
      'UPDATE workflows SET name = ?, description = ?, audience = ?, inactive_days = ?, updated_at = ? WHERE id = ?',
    ).run(input.name, input.description, input.audience, input.inactive_days, iso(now), id);
    writeSteps(db, id, input.steps);
  });
  return getWorkflow(db, id, now);
}

export function setWorkflowStatus(db: Db, id: number, status: WorkflowStatus): Workflow | null {
  const r = db.prepare('UPDATE workflows SET status = ?, updated_at = ? WHERE id = ?').run(status, iso(new Date()), id);
  return r.changes ? getWorkflow(db, id) : null;
}

export function deleteWorkflow(db: Db, id: number) {
  return db.prepare('DELETE FROM workflows WHERE id = ?').run(id).changes > 0;
}

/** Takes one person out of a sequence. They won't rejoin this workflow until they order and go quiet again. */
export function removeEnrollment(db: Db, workflowId: number, enrollmentId: number) {
  const r = db
    .prepare(
      "UPDATE workflow_enrollments SET status = 'removed', ended_at = ?, next_send_at = NULL WHERE id = ? AND workflow_id = ? AND status = 'active'",
    )
    .run(iso(new Date()), enrollmentId, workflowId);
  return r.changes > 0;
}

/** Records an unsubscribe and ends every running sequence for that person. Safe to repeat. */
export function unsubscribeLead(db: Db, leadId: number) {
  const lead = db.prepare('SELECT id, email_opt_out_at FROM leads WHERE id = ?').get(leadId) as
    | { id: number; email_opt_out_at: string | null }
    | undefined;
  if (!lead) return false;
  if (lead.email_opt_out_at) return true;
  const at = iso(new Date());
  transaction(db, () => {
    db.prepare('UPDATE leads SET email_opt_out_at = ? WHERE id = ?').run(at, leadId);
    db.prepare(
      "UPDATE workflow_enrollments SET status = 'unsubscribed', ended_at = ?, next_send_at = NULL WHERE lead_id = ? AND status = 'active'",
    ).run(at, leadId);
    addActivity(db, leadId, 'automation', 'Unsubscribed from marketing emails', at);
  });
  return true;
}

// ---------- rendering ----------

export interface TemplateSettings {
  brand: string;
  address: string;
  shopUrl: string;
  publicUrl: string;
}

export function templateSettings(cfg: EmailConfig | null): TemplateSettings {
  return {
    brand: cfg?.brand ?? process.env.EMAIL_BRAND ?? DEFAULT_BRAND,
    address: cfg?.address ?? process.env.EMAIL_ADDRESS ?? DEFAULT_ADDRESS,
    shopUrl: cfg?.shopUrl ?? process.env.SHOP_URL ?? process.env.WOO_URL ?? 'https://example.com',
    publicUrl: cfg?.publicUrl ?? process.env.PUBLIC_URL?.replace(/\/+$/, '') ?? '',
  };
}

export function renderStep(
  t: TemplateSettings,
  workflowId: number,
  step: Pick<WorkflowStep, 'subject' | 'body' | 'button_label'>,
  firstName: string,
  unsubscribeUrl: string,
) {
  return renderEmail(t, {
    subject: step.subject,
    body: step.body,
    buttonLabel: step.button_label,
    firstName,
    buttonUrl: withTracking(t.shopUrl, `workflow-${workflowId}`),
    unsubscribeUrl,
  });
}

// ---------- running ----------

export interface RunResult {
  enrolled: number;
  sent: number;
  failed: number;
  stopped: number;
  note: string | null;
}

let running = false;
export const isRunning = () => running;

const sentInLast24h = (db: Db, now: Date) =>
  (
    db
      .prepare("SELECT COUNT(*) AS n FROM email_sends WHERE status IN ('sent','test') AND sent_at > ?")
      .get(iso(addDays(now, -1))) as { n: number }
  ).n;

/** Ends sequences for people who ordered again, unsubscribed or were marked lost. */
function stopFinished(db: Db, now: Date) {
  const rows = db
    .prepare(
      `SELECT e.id, e.lead_id, w.name,
              CASE WHEN l.email_opt_out_at IS NOT NULL THEN 'unsubscribed'
                   WHEN l.last_order_at IS NOT NULL AND julianday(l.last_order_at) > julianday(e.enrolled_at) THEN 'ordered'
                   ELSE 'removed' END AS reason
       FROM workflow_enrollments e
       JOIN leads l ON l.id = e.lead_id
       JOIN workflows w ON w.id = e.workflow_id
       WHERE e.status = 'active'
         AND (l.email_opt_out_at IS NOT NULL
              OR (l.last_order_at IS NOT NULL AND julianday(l.last_order_at) > julianday(e.enrolled_at))
              OR l.stage = 'lost')`,
    )
    .all() as { id: number; lead_id: number; name: string; reason: EnrollmentStatus }[];
  const end = db.prepare('UPDATE workflow_enrollments SET status = ?, ended_at = ?, next_send_at = NULL WHERE id = ?');
  transaction(db, () => {
    for (const r of rows) {
      end.run(r.reason, iso(now), r.id);
      if (r.reason === 'ordered') addActivity(db, r.lead_id, 'automation', `Ordered again during the "${r.name}" workflow`, iso(now));
    }
  });
  return rows.length;
}

function enrollEligible(db: Db, now: Date) {
  const active = db.prepare("SELECT * FROM workflows WHERE status = 'active' ORDER BY id").all() as unknown as WorkflowRow[];
  const insert = db.prepare(
    "INSERT INTO workflow_enrollments (workflow_id, lead_id, status, next_step, next_send_at, enrolled_at) VALUES (?, ?, 'active', 0, ?, ?)",
  );
  let enrolled = 0;
  for (const wf of active) {
    const steps = getSteps(db, wf.id);
    if (!steps.length) continue;
    // Re-checked per workflow: someone enrolled by an earlier workflow is no longer eligible here.
    const ids = eligibleIds(db, wf, now);
    transaction(db, () => {
      for (const leadId of ids) {
        insert.run(wf.id, leadId, iso(addDays(now, steps[0].delay_days)), iso(now));
        addActivity(db, leadId, 'automation', `Joined the "${wf.name}" workflow`, iso(now));
      }
    });
    enrolled += ids.length;
  }
  return enrolled;
}

interface DueRow {
  id: number;
  workflow_id: number;
  lead_id: number;
  next_step: number;
  first_name: string;
  email: string;
  name: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * One full pass: stop, enrol, send. Never throws; the outcome is saved for the status bar.
 * `force` skips the sending-hours check (used by tests).
 */
export async function runWorkflows(
  db: Db,
  cfg: EmailConfig,
  sender: Sender,
  secret: string,
  { now = new Date(), force = false }: { now?: Date; force?: boolean } = {},
): Promise<RunResult> {
  const result: RunResult = { enrolled: 0, sent: 0, failed: 0, stopped: 0, note: null };
  if (running) return { ...result, note: 'A run is already in progress.' };
  running = true;
  let ok = true;
  try {
    result.stopped = stopFinished(db, now);
    result.enrolled = enrollEligible(db, now);

    const budget = cfg.dailyLimit - sentInLast24h(db, now);
    if (!force && !inSendWindow(cfg, now)) {
      result.note = `Outside sending hours (${cfg.sendHours[0]}:00–${cfg.sendHours[1]}:00). Due emails go out in the next window.`;
    } else if (budget <= 0) {
      result.note = `Daily limit of ${cfg.dailyLimit} emails reached. The rest go out tomorrow.`;
    } else {
      const due = db
        .prepare(
          `SELECT e.id, e.workflow_id, e.lead_id, e.next_step, l.first_name, l.email, w.name
           FROM workflow_enrollments e
           JOIN workflows w ON w.id = e.workflow_id
           JOIN leads l ON l.id = e.lead_id
           WHERE e.status = 'active' AND w.status = 'active' AND e.next_send_at <= ?
           ORDER BY e.next_send_at, e.id
           LIMIT ?`,
        )
        .all(iso(now), budget) as unknown as DueRow[];

      const t = templateSettings(cfg);
      const stepsCache = new Map<number, WorkflowStep[]>();
      const logSend = db.prepare(
        `INSERT INTO email_sends (workflow_id, enrollment_id, lead_id, step_position, to_email, subject, status, provider_id, error, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const advance = db.prepare('UPDATE workflow_enrollments SET next_step = ?, next_send_at = ? WHERE id = ?');
      const finish = db.prepare(
        'UPDATE workflow_enrollments SET status = ?, next_step = ?, next_send_at = NULL, ended_at = ? WHERE id = ?',
      );

      for (const [i, e] of due.entries()) {
        if (!stepsCache.has(e.workflow_id)) stepsCache.set(e.workflow_id, getSteps(db, e.workflow_id));
        const steps = stepsCache.get(e.workflow_id)!;
        const step = steps[e.next_step];
        if (!step) {
          finish.run('completed', e.next_step, iso(now), e.id);
          continue;
        }
        const unsubscribeUrl = `${t.publicUrl}/unsubscribe?t=${unsubscribeToken(e.lead_id, secret)}`;
        const msg = renderStep(t, e.workflow_id, step, greetingName(e.first_name), unsubscribeUrl);
        if (i > 0 && cfg.pauseMs) await sleep(cfg.pauseMs);
        try {
          const { id: providerId } = await sender({
            to: e.email,
            subject: msg.subject,
            html: msg.html,
            text: msg.text,
            headers: { 'List-Unsubscribe': `<${unsubscribeUrl}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
            idempotencyKey: `crm-enrollment-${e.id}-email-${e.next_step}`,
          });
          const at = iso(now);
          transaction(db, () => {
            logSend.run(e.workflow_id, e.id, e.lead_id, e.next_step, e.email, msg.subject, 'sent', providerId, null, at);
            const next = steps[e.next_step + 1];
            if (next) advance.run(e.next_step + 1, iso(addDays(now, next.delay_days)), e.id);
            else finish.run('completed', e.next_step + 1, at, e.id);
            addActivity(
              db,
              e.lead_id,
              'automation',
              `Workflow email ${e.next_step + 1} of ${steps.length} sent: "${msg.subject}"`,
              at,
            );
          });
          result.sent++;
        } catch (err) {
          const se = err instanceof SendError ? err : new SendError(String(err), true);
          if (se.retryable) {
            // Rate limit, outage or account problem: stop here and try again on the next run.
            ok = !se.config;
            result.note = se.config ? `Resend refused the email: ${se.message}` : `Paused sending: ${se.message}`;
            break;
          }
          const at = iso(now);
          transaction(db, () => {
            logSend.run(e.workflow_id, e.id, e.lead_id, e.next_step, e.email, msg.subject, 'failed', null, se.message, at);
            finish.run('failed', e.next_step, at, e.id);
            addActivity(db, e.lead_id, 'automation', `Workflow email couldn't be delivered: ${se.message}`, at);
          });
          result.failed++;
        }
      }
    }
  } catch (err) {
    ok = false;
    result.note = err instanceof Error ? err.message : String(err);
    console.error('Workflow run failed:', result.note);
  } finally {
    running = false;
  }
  const parts = [`${result.sent} sent`, `${result.enrolled} joined`];
  if (result.stopped) parts.push(`${result.stopped} finished early`);
  if (result.failed) parts.push(`${result.failed} failed`);
  const message = parts.join(', ') + '.' + (result.note ? ` ${result.note}` : '');
  setSetting(db, 'workflow_last_run', JSON.stringify({ at: iso(now), ok, message, ...result }));
  return result;
}

export function emailStatus(db: Db, cfg: EmailConfig | null, missing: string[], blockedReason: string | null): EmailStatus {
  const raw = getSetting(db, 'workflow_last_run');
  return {
    configured: !!cfg,
    missing,
    blockedReason,
    from: cfg?.from ?? null,
    dailyLimit: cfg?.dailyLimit ?? 0,
    sentLast24h: sentInLast24h(db, new Date()),
    sendHours: cfg ? `${cfg.sendHours[0]}:00–${cfg.sendHours[1]}:00 (${cfg.timezone})` : '',
    running,
    last: raw ? JSON.parse(raw) : null,
  };
}

/** Sends one email of a workflow to a team member's address, labelled as a test. */
export async function sendTest(
  db: Db,
  cfg: EmailConfig,
  sender: Sender,
  workflowId: number,
  position: number,
  to: string,
  firstName: string,
) {
  const step = getSteps(db, workflowId)[position];
  if (!step) return null;
  const t = templateSettings(cfg);
  const msg = renderStep(t, workflowId, step, greetingName(firstName), `${t.publicUrl}/unsubscribe?t=test`);
  const { id } = await sender({ to, subject: `[Test] ${msg.subject}`, html: msg.html, text: msg.text });
  db.prepare(
    `INSERT INTO email_sends (workflow_id, step_position, to_email, subject, status, provider_id, sent_at)
     VALUES (?, ?, ?, ?, 'test', ?, ?)`,
  ).run(workflowId, position, to, `[Test] ${msg.subject}`, id, iso(new Date()));
  return id;
}

export function scheduleWorkflows(db: Db, cfg: EmailConfig, sender: Sender, secret: string, minutes: number) {
  jobScheduled(db, 'Workflow emails', minutes);
  const run = () =>
    void runWorkflows(db, cfg, sender, secret)
      .then(() => jobOk(db, 'Workflow emails'))
      .catch((err) => (jobFailed(db, 'Workflow emails', err), console.error('Workflow run failed:', err instanceof Error ? err.message : err)));
  setTimeout(run, 30_000).unref();
  setInterval(run, minutes * 60_000).unref();
}

// ---------- ready-made sequences ----------

const SIGN_OFF = (greeting: string) => `${greeting},\nThe Kochin Jerky team`;

export const DEFAULT_WORKFLOWS: WorkflowInput[] = [
  {
    name: 'Win back quiet customers',
    description:
      "Four friendly check-ins over three weeks for customers who haven't ordered in 60 days. Stops as soon as they order again.",
    audience: 'customers',
    inactive_days: 60,
    steps: [
      {
        delay_days: 0,
        subject: "We've missed you at Kochin Jerky",
        body: [
          'Hi {{first_name}},',
          "It's been a little while since your last order, so we thought we'd say hello from all of us in Kochi.",
          "Nothing's changed in the way we make our jerky: premium cuts, bold marinades, naturally smoked and no preservatives. Every pack is still vacuum-sealed and shipped from our facility in Kochi to your door, anywhere in India.",
          'If your stash is running low, your next pack is just a few clicks away.',
          SIGN_OFF('Warm regards'),
        ].join('\n\n'),
        button_label: 'Shop jerky',
      },
      {
        delay_days: 7,
        subject: 'Sweet, smoky or fire hot?',
        body: [
          'Hi {{first_name}},',
          'Quick question: how do you like your jerky? Our range runs from sweet all the way to fire hot, in both beef and lean chicken.',
          "If you haven't tried our chicken jerky yet, it's a great place to start: high in protein, low in fat and full of flavour. It's an easy snack for the gym bag, the office drawer or a long drive.",
          "Not sure what to pick? Just reply to this email and we'll happily recommend a favourite.",
          SIGN_OFF('Cheers'),
        ].join('\n\n'),
        button_label: 'Find your flavour',
      },
      {
        delay_days: 7,
        subject: 'A snack that keeps up with you',
        body: [
          'Hi {{first_name}},',
          "Our customers take Kochin Jerky everywhere, from cricket grounds to dirt-bike trails. High in protein and naturally smoked, it's the kind of snack that actually keeps you going.",
          "It also keeps well, so a few packs in the cupboard means something good is always within reach. Stocking up now saves you a trip later.",
          SIGN_OFF('Best'),
        ].join('\n\n'),
        button_label: 'Stock up',
      },
      {
        delay_days: 7,
        subject: 'Shall we keep in touch?',
        body: [
          'Hi {{first_name}},',
          "We don't want to crowd your inbox, so this is our last note for now.",
          "Thank you for being a Kochin Jerky customer. As a small team in Kochi, every order genuinely means a lot to us, and we'd love to see you back whenever the craving hits.",
          "If you'd rather not hear from us, you can unsubscribe using the link below. No hard feelings.",
          SIGN_OFF('Warm regards'),
        ].join('\n\n'),
        button_label: 'Visit the store',
      },
    ],
  },
  {
    name: "Nudge leads who haven't ordered",
    description:
      "Three short emails for people who got in touch or started a checkout but haven't bought yet. Starts 14 days after they were added.",
    audience: 'leads',
    inactive_days: 14,
    steps: [
      {
        delay_days: 0,
        subject: 'Still thinking about Kochin Jerky?',
        body: [
          'Hi {{first_name}},',
          "Thanks for stopping by Kochin Jerky Co. We noticed you haven't placed an order yet, so here's a quick introduction.",
          "We're India's first premium beef jerky brand, made in Kochi, Kerala. Our jerky is high in protein, naturally smoked and made without preservatives, with halal meat from certified local suppliers.",
          "Have a look around the store whenever you're ready.",
          SIGN_OFF('Warm regards'),
        ].join('\n\n'),
        button_label: 'Explore the store',
      },
      {
        delay_days: 4,
        subject: 'What makes our jerky different',
        body: [
          'Hi {{first_name}},',
          'Good jerky starts with good meat. We use premium cuts, marinate them in bold flavours and dry them carefully for the perfect chew.',
          "Prefer something leaner? Our chicken jerky is high in protein and low in fat. And with flavours from sweet to fire hot, there's one for every taste.",
          'Every pack is vacuum-sealed for freshness and shipped across India.',
          SIGN_OFF('Cheers'),
        ].join('\n\n'),
        button_label: 'See the range',
      },
      {
        delay_days: 6,
        subject: 'Any questions before your first pack?',
        body: [
          'Hi {{first_name}},',
          'Trying a new snack can raise a few questions: how spicy is it, how long does it keep, how quickly will it arrive?',
          "We're happy to help. Just reply to this email, or message us on WhatsApp at +91 99959 50087. If it still isn't solved, call or WhatsApp +91 99959 60088.",
          'This is the last email in this short series. We hope to see you in the store soon.',
          SIGN_OFF('Warm regards'),
        ].join('\n\n'),
        button_label: 'Visit the store',
      },
    ],
  },
];

/** Adds the ready-made sequences once, paused, so the team can review them before anything is sent. */
export function ensureDefaultWorkflows(db: Db) {
  if (getSetting(db, 'workflows_seeded')) return;
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as { n: number };
  if (n === 0) for (const wf of DEFAULT_WORKFLOWS) createWorkflow(db, wf, 'paused');
  setSetting(db, 'workflows_seeded', '1');
}
