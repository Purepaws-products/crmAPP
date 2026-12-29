// A customer's right to see and remove what we hold about them. Export gathers every row that points
// at the person; erasing removes who they are but keeps the order and accounting figures, which the
// business has to keep. Erasure is remembered only as hashes, so a store sync doesn't bring them back.
import fs from 'node:fs';
import path from 'node:path';
import { transaction, type Db } from './db.ts';
import { HttpError } from './http.ts';
import { emailKey, phoneKey } from './customers.ts';
import { addressHash, suppress } from './suppression.ts';
import { awbDir } from './tracking.ts';

export interface PersonQuery {
  lead_id?: number;
  email?: string;
  phone?: string;
}

type Row = Record<string, any>;

/** Whether this address or number was erased, on or after the given record's date. Newer records are a fresh start. */
export function erasedSince(db: Db, emailOrPhone: string | null | undefined, recordAt: string) {
  const key = emailOrPhone?.includes('@') ? emailKey(emailOrPhone) : phoneKey(emailOrPhone ?? null) && `phone:${phoneKey(emailOrPhone ?? null)}`;
  return !!key && !!db.prepare("SELECT 1 FROM email_suppressions WHERE email_hash = ? AND reason = 'erased' AND at >= ?").get(addressHash(key), recordAt);
}

/** Everything that identifies this person, following their orders and contact rows one step. */
function find(db: Db, q: PersonQuery) {
  const emails = new Set<string>();
  const phones = new Set<string>();
  const add = (email: unknown, phone: unknown) => {
    const e = emailKey(email as string);
    const p = phoneKey(phone as string);
    if (e) emails.add(e);
    if (p) phones.add(p);
  };
  add(q.email, q.phone);
  const given = q.lead_id ? (db.prepare('SELECT email, phone FROM leads WHERE id = ?').get(q.lead_id) as Row | undefined) : undefined;
  if (q.lead_id && !given) throw new HttpError(404, 'No such customer');
  add(given?.email, given?.phone);
  if (!emails.size && !phones.size && !q.lead_id) throw new HttpError(400, 'Give an email address or a phone number');

  const all = (sql: string) => db.prepare(sql).all() as Row[];
  const is = (email: unknown, phone: unknown) => emails.has(emailKey(email as string)) || phones.has(phoneKey(phone as string));
  const leads = all('SELECT * FROM leads').filter((l) => l.id === q.lead_id || is(l.email, l.phone));
  const leadIds = new Set(leads.map((l) => l.id as number));
  const orders = all('SELECT * FROM orders').filter((o) => leadIds.has(o.lead_id) || is(o.email, o.phone ?? o.phone_raw));
  for (const r of [...leads, ...orders]) add(r.email, r.phone ?? r.phone_raw);
  return { emails, phones, leads, orders, leadIds, orderIds: new Set(orders.map((o) => o.id as number)), is, all };
}

/** Rows of each table that belong to the person. */
function related(db: Db, p: ReturnType<typeof find>) {
  const { all, is, leadIds, orderIds, phones } = p;
  const mine = (r: Row) => leadIds.has(r.lead_id) || orderIds.has(r.order_id);
  const byPhone = (r: Row) => phones.has(phoneKey(r.phone));
  return {
    activities: all('SELECT * FROM activities').filter(mine),
    order_items: all('SELECT * FROM order_items').filter(mine),
    whatsapp_sent: all('SELECT * FROM notifications').filter((r) => mine(r) || byPhone(r)),
    whatsapp_received: all('SELECT * FROM wa_inbound').filter(byPhone),
    whatsapp_contact: all('SELECT * FROM wa_contacts').filter(byPhone),
    whatsapp_carts: all('SELECT * FROM wa_carts').filter((r) => mine(r) || byPhone(r)),
    workflow_emails: all('SELECT * FROM email_sends').filter((r) => mine(r) || is(r.to_email, null)),
    order_emails: all('SELECT * FROM order_emails').filter(mine),
    outreach: all('SELECT * FROM outreach_messages').filter((r) => leadIds.has(r.lead_id)),
    website_visits: all('SELECT * FROM checkout_events').filter((r) => is(r.email, r.phone)),
    reminders: all('SELECT * FROM recovery_sends').filter((r) => is(r.email, r.phone)),
    offers: all('SELECT * FROM segment_members').filter((r) => is(r.email, r.phone)),
  };
}

export function exportPerson(db: Db, q: PersonQuery) {
  const p = find(db, q);
  return { emails: [...p.emails], phones: [...p.phones], profile: p.leads, orders: p.orders, ...related(db, p) };
}

/** What erasing would touch, so the owner can check it's one person (shops and families share numbers). */
export function previewErase(db: Db, q: PersonQuery) {
  const p = find(db, q);
  const names = new Set([...p.leads.map((l) => `${l.first_name} ${l.last_name}`.trim()), ...p.orders.map((o) => o.customer_name as string)]);
  return { names: [...names], emails: [...p.emails], phones: [...p.phones], orders: p.orders.length };
}

export function erasePerson(db: Db, q: PersonQuery, uploadsRoot: string | null, now = new Date()) {
  const p = find(db, q);
  const r = related(db, p);
  const open = p.orders.filter((o) => !o.history_only && !['delivered', 'cancelled', 'returned'].includes(o.stage));
  if (open.length) throw new HttpError(409, `Order ${open.map((o) => o.number).join(', ')} is still on its way. Deliver or cancel it first.`);
  const at = now.toISOString();
  const run = (sql: string, rows: Row[], key = 'id', ...values: unknown[]) => {
    const st = db.prepare(sql);
    for (const row of rows) st.run(...(values as never[]), row[key]);
  };

  transaction(db, () => {
    for (const e of p.emails) suppress(db, e, 'erased', null, now);
    for (const phone of p.phones) suppress(db, `phone:${phone}`, 'erased', null, now);
    for (const l of p.leads) {
      const external = l.external_source ? `erased:${addressHash(String(l.external_id ?? l.email))}` : null;
      db.prepare(
        `UPDATE leads SET first_name = 'Erased', last_name = '', email = ?, phone = NULL, company = 'Individual', title = NULL, notes = NULL,
           external_id = ?, email_opt_out_at = COALESCE(email_opt_out_at, ?), updated_at = ? WHERE id = ?`,
      ).run(`erased-${l.id}@erased.invalid`, external, at, at, l.id);
    }
    run(
      `UPDATE orders SET customer_name = 'Erased', phone = NULL, phone_raw = NULL, email = NULL, address_1 = NULL, address_2 = NULL, notes = NULL,
         tracking_photo = NULL, payment_ref = NULL WHERE id = ?`,
      p.orders,
    );
    run('UPDATE order_events SET note = NULL WHERE order_id = ?', p.orders);
    run('DELETE FROM logistics_webhooks WHERE order_id = ?', p.orders);
    run('DELETE FROM chat_pay_links WHERE order_id = ?', p.orders);
    run('DELETE FROM activities WHERE id = ?', r.activities);
    run("UPDATE notifications SET name = NULL, phone = NULL, payload = '{}', error = NULL, idem_key = 'erased:' || id, status = CASE status WHEN 'queued' THEN 'skipped' ELSE status END WHERE id = ?", r.whatsapp_sent);
    run('DELETE FROM wa_inbound WHERE id = ?', r.whatsapp_received);
    run('DELETE FROM wa_contacts WHERE phone = ?', r.whatsapp_contact, 'phone');
    run('DELETE FROM wa_user_ids WHERE phone = ?', r.whatsapp_contact, 'phone');
    run('DELETE FROM wa_ai_runs WHERE phone = ?', r.whatsapp_contact, 'phone');
    run("UPDATE wa_carts SET phone = 'erased', address = NULL, note = NULL WHERE id = ?", r.whatsapp_carts);
    run("UPDATE email_sends SET to_email = '' WHERE id = ?", r.workflow_emails);
    run("UPDATE order_emails SET to_email = NULL, status = CASE status WHEN 'queued' THEN 'skipped' ELSE status END WHERE id = ?", r.order_emails);
    run("UPDATE outreach_messages SET from_addr = NULL, subject = NULL, body = NULL, summary = NULL, draft = NULL, slots = NULL, draft_status = 'none' WHERE id = ?", r.outreach);
    for (const id of p.leadIds) db.prepare("UPDATE outreach_enrollments SET email = '', status = 'stopped' WHERE lead_id = ?").run(id);
    run('DELETE FROM checkout_events WHERE id = ?', r.website_visits);
    run('UPDATE recovery_sends SET phone = NULL, email = NULL WHERE id = ?', r.reminders);
    const blank = db.prepare("UPDATE segment_members SET person = 'erased:' || rowid, name = NULL, phone = NULL, email = NULL, status = CASE status WHEN 'queued' THEN 'failed' ELSE status END WHERE campaign_id = ? AND person = ?");
    for (const m of r.offers) blank.run(m.campaign_id, m.person);
  });

  // Courier slips show a name and address.
  if (uploadsRoot) for (const o of p.orders) if (o.tracking_photo) fs.rmSync(path.join(awbDir(uploadsRoot), path.basename(o.tracking_photo)), { force: true });
  return { orders: p.orders.length, customers: p.leads.length };
}
