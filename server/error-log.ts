import type { Db } from './db.ts';
import type { ErrorEntry } from '../shared/error-log.ts';

/**
 * The error log: problems the owner should read and fix, kept in the database.
 * Every console.error in the server lands here too (see captureConsoleErrors), so
 * background jobs (syncs, autopilot, WhatsApp, posting) need no extra code.
 */

const KEEP = 1000;
let writing = false;

export interface NewError {
  area: string;
  title: string;
  message: string;
  details?: unknown;
  /** A page in the CRM where it can be fixed, e.g. /marketing/google-tests/3. */
  link?: string | null;
}

/** Same problem again while it is still open: count it on the same entry instead of a new one. */
export function logError(db: Db, e: NewError, now = new Date()): number | null {
  if (writing) return null;
  writing = true;
  try {
    const at = now.toISOString();
    const message = e.message.slice(0, 2000);
    const details = e.details === undefined ? null : JSON.stringify(e.details, null, 2).slice(0, 20_000);
    const same = db
      .prepare('SELECT id FROM error_log WHERE resolved_at IS NULL AND area = ? AND title = ? AND message = ? ORDER BY id DESC LIMIT 1')
      .get(e.area, e.title, message) as { id: number } | undefined;
    if (same) {
      db.prepare('UPDATE error_log SET last_at = ?, count = count + 1, details = COALESCE(?, details), link = COALESCE(?, link) WHERE id = ?').run(at, details, e.link ?? null, same.id);
      return same.id;
    }
    const r = db
      .prepare('INSERT INTO error_log (at, last_at, area, title, message, details, link) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(at, at, e.area, e.title.slice(0, 200), message, details, e.link ?? null);
    db.prepare('DELETE FROM error_log WHERE id <= (SELECT id FROM error_log ORDER BY id DESC LIMIT 1 OFFSET ?)').run(KEEP);
    return Number(r.lastInsertRowid);
  } catch {
    return null; // the log must never break what was failing
  } finally {
    writing = false;
  }
}

type Row = Omit<ErrorEntry, 'hint'>;

export function listErrors(db: Db, opts: { open?: boolean } = {}): ErrorEntry[] {
  const rows = db
    .prepare(`SELECT * FROM error_log ${opts.open ? 'WHERE resolved_at IS NULL' : ''} ORDER BY COALESCE(resolved_at, '9') DESC, last_at DESC LIMIT 300`)
    .all() as unknown as Row[];
  return rows.map((r) => ({ ...r, hint: errorHint(r.area, r.message) }));
}

export function openErrorCount(db: Db): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM error_log WHERE resolved_at IS NULL').get() as { n: number }).n;
}

export function resolveError(db: Db, id: number | 'all', now = new Date()) {
  if (id === 'all') db.prepare('UPDATE error_log SET resolved_at = ? WHERE resolved_at IS NULL').run(now.toISOString());
  else db.prepare('UPDATE error_log SET resolved_at = ? WHERE id = ?').run(now.toISOString(), id);
}

export function clearResolved(db: Db) {
  db.prepare('DELETE FROM error_log WHERE resolved_at IS NOT NULL').run();
}

/** What to do about the common ones, in plain words. */
export function errorHint(area: string, message: string): string | null {
  const m = message;
  if (area === 'Feeds & jobs') return 'Open the linked page. This marks itself fixed once the job or feed works again.';
  if (/per-day minimum|at least ₹\d+ a day for each campaign/i.test(m))
    return 'Open the test, press "Raise the budget and create again" (or Change the settings), then Create in Google again. Nothing was made, so nothing was spent.';
  if (/developer token/i.test(m)) return 'The Google Ads developer token is not approved yet or was copied wrong. Check it in Google Ads → Tools → API Center.';
  if (/refresh_token|sign-in|invalid_grant/i.test(m)) return 'The Google sign-in has run out. Run the sign-in script again and update GOOGLE_ADS_REFRESH_TOKEN on the server.';
  if (/Customer Match terms/i.test(m)) return 'Accept the Customer Match terms in Google Ads (Audience manager → Your data segments), then send the list again.';
  if (/policy/i.test(m) && /google/i.test(area)) return 'Google refused the words of an ad. Change the line it names (no all-capitals, no "click here", no claims it can\'t check) and try again.';
  if (/session has expired|access token|OAuthException|Error validating access token/i.test(m))
    return 'The Meta (Facebook) access token has run out. Make a new long-lived token and update it on the server.';
  if (/insufficient|credit balance/i.test(m)) return 'The Claude account is out of credit. Top it up at console.anthropic.com → Billing.';
  if (/ECONNREFUSED|ETIMEDOUT|fetch failed|network|timed? ?out/i.test(m)) return 'A service could not be reached. It is usually brief: the next automatic run tries again. If it keeps coming back, check that the service is up.';
  if (/woocommerce|consumer key|woo/i.test(`${area} ${m}`) && /401|403|unauthori[sz]ed|forbidden/i.test(m)) return 'The store refused the CRM\'s key. Make a new WooCommerce REST key (Read/Write) and update it on the server.';
  if (/whatsapp/i.test(area) && /token|190|expired/i.test(m)) return 'The WhatsApp access token has run out or was revoked. Make a new permanent token in Meta Business settings → System users.';
  return null;
}

/** A short area name from the start of a log line ("Google ads sync failed: …"). */
export function areaOf(text: string): string {
  const t = text.toLowerCase();
  if (/google/.test(t)) return 'Google ads';
  if (/whatsapp/.test(t)) return 'WhatsApp';
  if (/instagram|facebook/.test(t)) return 'Instagram & Facebook';
  if (/meta|audience|ad analysis|ads report/.test(t)) return 'Meta ads';
  if (/content|video|picture|post/.test(t)) return 'Content';
  if (/ship/.test(t)) return 'Shipping';
  if (/order|woo|store|coupon/.test(t)) return 'Store & orders';
  if (/backup|snapshot/.test(t)) return 'Backups';
  return 'Server';
}

/** Turns console.error(...) lines into error log entries (and still prints them). */
export function captureConsoleErrors(db: Db) {
  const original = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    original(...args);
    const first = typeof args[0] === 'string' ? args[0] : '';
    const rest = (first ? args.slice(1) : args).map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
    const title = first.replace(/:\s*$/, '').trim() || 'Unexpected error';
    const err = args.find((a): a is Error => a instanceof Error);
    const info = (err as { info?: unknown } | undefined)?.info;
    logError(db, { area: areaOf(title + ' ' + rest), title, message: rest || title, details: info ?? (err?.stack ? { stack: err.stack.split('\n').slice(0, 8) } : undefined) });
  };
}
