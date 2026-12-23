import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Copy, MessageCircle, RefreshCw } from 'lucide-react';
import {
  useWaAssistantTry,
  type WaAssistantTry,
  useWaAudience,
  useWaAutomation,
  useWaBroadcasts,
  useWaContacts,
  useWaCreateBroadcast,
  useWaMessages,
  useWaRefreshTemplates,
  useWaRegisterWebhook,
  useWaSetOptIn,
  useWaSettings,
  useWaStatus,
  useWaSubmitTemplates,
  useWaTest,
} from '../api.ts';
import { fmtDate, fmtNumber, fmtRelative } from '../format.ts';
import { Switch } from '../components/Switch.tsx';
import { ChatMenuCard } from '../components/ChatMenuCard.tsx';
import { useToast } from '../components/Toast.tsx';
import { Modal } from '../components/Modal.tsx';
import { WaTabs } from './WhatsAppInbox.tsx';
import { ShopCard } from './WhatsAppShop.tsx';
import {
  WA_AUTOMATIONS,
  WA_AUTOMATION_INFO,
  WA_EVENT_LABELS,
  WA_STATUS_LABELS,
  WA_TEMPLATES,
  type WaAudience,
  type WaAutomation,
  type WaParam,
  type WaSettings,
  type WaStatus,
  type WaTemplateInfo,
} from '../../shared/whatsapp.ts';

const REQUIRED = new Set(WA_TEMPLATES.map((t) => t.name));
const STATE_LABEL: Record<WaTemplateInfo['status'], string> = {
  approved: 'Approved',
  pending: 'In review',
  rejected: 'Rejected',
  paused: 'Paused',
  missing: 'Not submitted',
};

export function WhatsAppPage() {
  const { data: s, isLoading, isError } = useWaStatus();

  return (
    <>
      <div className="page-header">
        <div>
          <h1>WhatsApp</h1>
          <p className="muted page-sub">Order updates, reminders and offers sent automatically</p>
        </div>
        <WaTabs />
      </div>

      {isLoading && <div className="loading">Loading WhatsApp…</div>}
      {isError && <div className="empty">WhatsApp settings couldn't be loaded. Refresh to try again.</div>}
      {s && (
        <>
          <Connection s={s} />
          {(!s.configured || !s.last_webhook_at) && <Setup s={s} />}
          <Automations s={s} />
          <ChatMenuCard channel="whatsapp" />
          {s.configured && <ShopCard />}
          <Templates s={s} />
          <Offers s={s} />
          <Consent s={s} />
          <Messages />
        </>
      )}
    </>
  );
}

function Connection({ s }: { s: WaStatus }) {
  const via = s.provider === 'meta' ? 'Meta' : '360dialog';
  if (!s.configured)
    return (
      <div className="store-sync">
        <MessageCircle aria-hidden />
        <span>
          <strong>WhatsApp isn't connected.</strong>{' '}
          <span className="muted">Messages are prepared and shown on each order, but nothing is sent until {s.missing.join(', ')} is set on the server.</span>
        </span>
      </div>
    );
  return (
    <div className="store-sync">
      <MessageCircle aria-hidden />
      <span>
        <strong>Connected through {via}</strong>{' '}
        <span className="muted">
          {fmtNumber(s.counts.sent_24h)} sent in the last 24 hours
          {s.counts.failed_24h ? ` · ${fmtNumber(s.counts.failed_24h)} failed` : ''}
          {s.counts.queued ? ` · ${fmtNumber(s.counts.queued)} waiting` : ''}
          {s.last_webhook_at ? ` · last delivery report ${fmtRelative(s.last_webhook_at)}` : ' · no delivery reports yet'}
          {s.blocked ? ` · ${s.blocked}` : ''}
        </span>
      </span>
    </div>
  );
}

function CopyText({ text, label }: { text: string; label: string }) {
  const toast = useToast();
  return (
    <span className="copy-line">
      <code>{text}</code>
      <button
        className="icon-btn"
        aria-label={`Copy ${label}`}
        onClick={() => navigator.clipboard.writeText(text).then(() => toast(`${label} copied`))}
      >
        <Copy size={16} aria-hidden />
      </button>
    </span>
  );
}

function Setup({ s }: { s: WaStatus }) {
  const register = useWaRegisterWebhook();
  const toast = useToast();
  const templatesDone = s.templates.filter((t) => REQUIRED.has(t.name)).every((t) => t.status === 'approved');
  const webhook = (
    <>
      {s.webhook_url ? (
        s.configured && (
          <button
            className="btn btn-sm wa-step-btn"
            disabled={register.isPending}
            onClick={() =>
              register.mutate(undefined, {
                onSuccess: () => toast(s.provider === 'meta' ? 'Webhook registered with Meta' : 'Webhook registered with 360dialog'),
                onError: (e) => toast(e.message),
              })
            }
          >
            Register webhook
          </button>
        )
      ) : (
        ' Set PUBLIC_URL on the server first.'
      )}
    </>
  );
  if (s.provider === '360dialog')
    return (
      <section className="card wa-card">
        <div className="card-header">
          <h2>Finish setting up</h2>
        </div>
        <ol className="wa-steps card-body">
          <li className={s.configured ? 'done' : ''}>
            <strong>Connect the number</strong> in 360dialog and add the API key to the server as <code>WHATSAPP_API_KEY</code>.
          </li>
          <li className={s.last_webhook_at ? 'done' : ''}>
            <strong>Turn on delivery reports and replies.</strong> {webhook}
          </li>
          <li className={templatesDone ? 'done' : ''}>
            <strong>Submit the message templates below</strong> in 360dialog for Meta's approval.
          </li>
          <li className={Object.values(s.automations).some(Boolean) ? 'done' : ''}>
            <strong>Switch on</strong> the automatic messages you want.
          </li>
        </ol>
      </section>
    );
  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Finish setting up</h2>
      </div>
      <ol className="wa-steps card-body">
        <li className={s.configured ? 'done' : ''}>
          <strong>Get a new number.</strong> A SIM that has never been on WhatsApp and can receive an SMS. Your main number stays on the WhatsApp Business app.
        </li>
        <li className={s.configured ? 'done' : ''}>
          <strong>Add it to Meta.</strong> At developers.facebook.com, create a Business app for Kochin Jerky Company and add WhatsApp. Add the new number, verify it
          by SMS, set the display name, and add a payment card in WhatsApp Manager.
        </li>
        <li className={s.configured ? 'done' : ''}>
          <strong>Connect the app.</strong> In Business settings, add a system user, give it the app and the WhatsApp account, and generate a token with
          whatsapp_business_messaging and whatsapp_business_management. Put the token, phone number ID, WhatsApp Business Account ID, app ID and app secret in the
          server settings{s.missing.length ? ` (missing: ${s.missing.join(', ')})` : ''}.
        </li>
        <li className={s.last_webhook_at ? 'done' : ''}>
          <strong>Turn on delivery reports and replies.</strong> {webhook}
        </li>
        <li className={templatesDone ? 'done' : ''}>
          <strong>Submit the message templates</strong> with the button under Message templates. Meta usually approves them within a day.
        </li>
        <li className={Object.values(s.automations).some(Boolean) ? 'done' : ''}>
          <strong>Switch on</strong> the automatic messages you want.
        </li>
      </ol>
    </section>
  );
}

const SETTING_FIELD: Partial<Record<WaAutomation, { key: keyof WaSettings; before: string; after: string; min: number; max: number }>> = {
  payment_reminder: { key: 'payment_reminder_hours', before: 'Send', after: 'hours after the order', min: 1, max: 48 },
  lead_followup: { key: 'lead_followup_hours', before: 'Send', after: 'hours after the lead is added', min: 0, max: 48 },
  reorder_reminder: { key: 'reorder_days', before: 'Send', after: 'days after their last order', min: 7, max: 365 },
};

function SettingInput({ s, a }: { s: WaStatus; a: WaAutomation }) {
  const f = SETTING_FIELD[a];
  const save = useWaSettings();
  const toast = useToast();
  const [value, setValue] = useState<string | null>(null);
  if (!f) return null;
  const current = String(s.settings[f.key]);
  const commit = () => {
    if (value == null || value === current) return setValue(null);
    const n = Number(value);
    if (!Number.isFinite(n) || n < f.min || n > f.max) {
      toast(`Enter a number from ${f.min} to ${f.max}`);
      return setValue(null);
    }
    save.mutate({ [f.key]: n }, { onSuccess: () => toast('Saved'), onError: (e) => toast(e.message), onSettled: () => setValue(null) });
  };
  return (
    <label className="wa-setting subtle">
      {f.before}
      <input
        className="input input-num"
        inputMode="numeric"
        value={value ?? current}
        onChange={(e) => setValue(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      />
      {f.after}
    </label>
  );
}

/** Facts the reply assistant may use beyond products, prices, delivery and orders. */
function AssistantNotes({ s }: { s: WaStatus }) {
  const save = useWaSettings();
  const toast = useToast();
  const [value, setValue] = useState<string | null>(null);
  const current = s.settings.assistant_notes ?? '';
  return (
    <label className="wa-setting wa-notes subtle">
      What the assistant should know (hours, storage and shelf life, returns, bulk orders…). It answers only from these notes and the app’s own products, prices,
      delivery charges and orders.
      <textarea
        className="input"
        rows={5}
        maxLength={6000}
        placeholder={'We reply 9 am to 7 pm, Monday to Saturday.\nUnopened packs keep 6 months in a cool, dry place; eat within 3 days of opening.\nBulk and corporate orders: the team replies with a quote.'}
        value={value ?? current}
        onChange={(e) => setValue(e.target.value)}
        onBlur={() => {
          if (value == null || value === current) return setValue(null);
          save.mutate({ assistant_notes: value }, { onSuccess: () => toast('Saved'), onError: (e) => toast(e.message), onSettled: () => setValue(null) });
        }}
      />
    </label>
  );
}

/** Where customers reach a person: the assistant gives these, with a contact card to tap. */
function ContactFields({ s }: { s: WaStatus }) {
  const save = useWaSettings();
  const toast = useToast();
  const [edit, setEdit] = useState<{ contact_phone?: string; contact_email?: string }>({});
  const field = (key: 'contact_phone' | 'contact_email', label: string, type: string) => (
    <label className="wa-setting subtle">
      {label}
      <input
        className="input"
        type={type}
        value={edit[key] ?? s.settings[key]}
        onChange={(e) => setEdit({ ...edit, [key]: e.target.value })}
        onBlur={() => {
          const v = edit[key];
          if (v == null || v === s.settings[key]) return setEdit({});
          save.mutate({ [key]: v }, { onSuccess: () => toast('Saved'), onError: (e) => toast(e.message), onSettled: () => setEdit({}) });
        }}
      />
    </label>
  );
  return (
    <div className="wa-contact-fields">
      <div className="subtle">When a customer asks for a person, or the chat can’t help, the assistant gives these with a contact card they can tap:</div>
      {field('contact_phone', 'Phone (call or WhatsApp)', 'tel')}
      {field('contact_email', 'Email', 'email')}
    </div>
  );
}

const ACTION_TEXT: Record<WaAssistantTry['action'], string> = {
  reply: 'Replies',
  send_catalog: 'Replies with the shop menu',
  handoff: 'Passes to the team, with the contact card',
  contact: 'Gives the contact details and card',
};

/** Ask the assistant something as a customer would, and see its answer. Nothing is sent. */
function TryAssistant() {
  const ask = useWaAssistantTry();
  const [message, setMessage] = useState('');
  const [phone, setPhone] = useState('');
  const run = () => message.trim() && ask.mutate({ message, phone: phone.trim() || null });
  return (
    <div className="wa-try">
      <div className="wa-auto-label">Try it</div>
      <div className="subtle">Write as a customer would. Nothing is sent. Add a customer’s number to answer with their orders.</div>
      <textarea className="input" rows={2} maxLength={1000} placeholder="Is the beef jerky spicy? How much is delivery to Bangalore?" value={message} onChange={(e) => setMessage(e.target.value)} />
      <div className="wa-try-row">
        <input className="input" type="tel" placeholder="Customer’s number (optional)" value={phone} onChange={(e) => setPhone(e.target.value)} />
        <button className="btn" disabled={ask.isPending || !message.trim()} onClick={run}>
          {ask.isPending ? 'Thinking…' : 'Ask'}
        </button>
      </div>
      {ask.error && <div className="wa-error">{ask.error.message}</div>}
      {ask.data && (
        <div className="wa-try-answer">
          <div className="subtle">
            {ACTION_TEXT[ask.data.action]}
            {ask.data.handoff_reason ? ` · ${ask.data.handoff_reason}` : ''}
          </div>
          <div className="wa-try-bubble">{ask.data.reply}</div>
          {ask.data.contact_card && <div className="wa-try-bubble subtle">Contact card: Kochin Jerky Company</div>}
        </div>
      )}
    </div>
  );
}

function Automations({ s }: { s: WaStatus }) {
  const toggle = useWaAutomation();
  const toast = useToast();
  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Automatic messages</h2>
      </div>
      <ul className="wa-autos">
        {WA_AUTOMATIONS.map((a) => {
          const info = WA_AUTOMATION_INFO[a];
          const waiting = info.templates.filter((n) => s.templates.find((t) => t.name === n)?.status !== 'approved');
          const on = s.automations[a];
          const canTurnOn = s.configured && waiting.length === 0;
          return (
            <li key={a}>
              <div className="wa-auto-text">
                <div className="wa-auto-label">{info.label}</div>
                <div className="subtle">{info.description}</div>
                <SettingInput s={s} a={a} />
                {a === 'ai_reply' && (
                  <>
                    <AssistantNotes s={s} />
                    <ContactFields s={s} />
                    <TryAssistant />
                  </>
                )}
                {!on && !canTurnOn && (
                  <div className="subtle">
                    {!s.configured ? 'Connect WhatsApp to switch this on' : `Needs an approved template: ${waiting.join(', ')}`}
                  </div>
                )}
              </div>
              <Switch
                on={on}
                label={info.label}
                disabled={toggle.isPending || (!on && !canTurnOn)}
                onChange={(next) =>
                  toggle.mutate(
                    { name: a, on: next },
                    { onSuccess: () => toast(`${info.label} ${next ? 'on' : 'off'}`), onError: (e) => toast(e.message) },
                  )
                }
              />
            </li>
          );
        })}
      </ul>
      <p className="subtle wa-foot">
        Customers who reply STOP get no more automatic messages, and anyone who replies STOP PROMOTIONS stops getting offers. Reorder reminders and offers only
        go to customers who agreed to them.
      </p>
    </section>
  );
}

function StateText({ status }: { status: WaTemplateInfo['status'] }) {
  return <span className={`stage-text tpl-${status}`}>{STATE_LABEL[status]}</span>;
}

function Templates({ s }: { s: WaStatus }) {
  const refresh = useWaRefreshTemplates();
  const submit = useWaSubmitTemplates();
  const test = useWaTest();
  const toast = useToast();
  const [open, setOpen] = useState<string | null>(null);
  const [testPhone, setTestPhone] = useState('');
  const needed = WA_TEMPLATES.map((spec) => ({ spec, info: s.templates.find((t) => t.name === spec.name)! }));
  const others = s.templates.filter((t) => !REQUIRED.has(t.name));
  const approved = s.templates.filter((t) => t.status === 'approved');
  const missing = needed.filter((x) => x.info.status === 'missing').length;
  const [testTemplate, setTestTemplate] = useState('');

  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Message templates</h2>
        {s.configured && (
          <div className="header-actions">
          {s.can_submit_templates && missing > 0 && (
            <button
              className="btn btn-sm btn-primary"
              disabled={submit.isPending}
              onClick={() =>
                submit.mutate(undefined, {
                  onSuccess: (r) => {
                    const bad = r.results.filter((x) => !x.ok);
                    toast(bad.length ? `${bad[0].name}: ${bad[0].error}` : `Sent ${r.results.length} template${r.results.length === 1 ? '' : 's'} to Meta for approval`);
                  },
                  onError: (e) => toast(e.message),
                })
              }
            >
              Submit {missing} to Meta
            </button>
          )}
          <button
            className="btn btn-sm"
            disabled={refresh.isPending}
            onClick={() => refresh.mutate(undefined, { onSuccess: () => toast('Templates refreshed'), onError: (e) => toast(e.message) })}
          >
            <RefreshCw size={16} aria-hidden /> Refresh
          </button>
          </div>
        )}
      </div>
      <div className="card-body">
        <p className="subtle">
          WhatsApp only lets businesses start a conversation with a template Meta has approved.{' '}
          {s.can_submit_templates
            ? 'Submit the ones the app needs with the button; Meta reviews them, usually within a day.'
            : 'Submit each one below with the same name, language English and the category shown.'} {s.templates_checked_at ? `Checked ${fmtRelative(s.templates_checked_at)}.` : ''}
          {s.templates_error ? ` Last check failed: ${s.templates_error}` : ''}
        </p>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Template</th>
                <th className="hide-sm">Used for</th>
                <th className="hide-sm">Category</th>
                <th>Status</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {needed.map(({ spec, info }) => (
                <TemplateRow key={spec.name} name={spec.name} purpose={spec.purpose} category={spec.category} status={info.status} open={open === spec.name} onToggle={() => setOpen(open === spec.name ? null : spec.name)}>
                  <pre className="payload wa-body">{spec.body}</pre>
                  <div className="subtle">
                    Sample values: {spec.sample.map((v, i) => `{{${i + 1}}} ${v}`).join(' · ')}
                    {spec.stop_button ? ' · Add a "Marketing opt-out" button (Stop promotions)' : ''}
                  </div>
                  <CopyText text={spec.body} label="Template text" />
                </TemplateRow>
              ))}
              {others.map((t) => (
                <TemplateRow key={`${t.name}:${t.language}`} name={t.name} purpose="Your own" category={t.category} status={t.status} open={open === t.name} onToggle={() => setOpen(open === t.name ? null : t.name)}>
                  <pre className="payload wa-body">{t.body || '(no body text)'}</pre>
                </TemplateRow>
              ))}
            </tbody>
          </table>
        </div>
        {s.configured && approved.length > 0 && (
          <form
            className="wa-test"
            onSubmit={(e) => {
              e.preventDefault();
              test.mutate(
                { phone: testPhone, template: testTemplate || approved[0].name },
                { onSuccess: () => toast('Test sent. Check the phone.'), onError: (err) => toast(err.message) },
              );
            }}
          >
            <span className="field-label">Send a test</span>
            <select className="select" value={testTemplate || approved[0].name} onChange={(e) => setTestTemplate(e.target.value)} aria-label="Template">
              {approved.map((t) => (
                <option key={`${t.name}:${t.language}`} value={t.name}>
                  {t.name}
                </option>
              ))}
            </select>
            <input className="input" placeholder="Mobile number" inputMode="tel" value={testPhone} onChange={(e) => setTestPhone(e.target.value)} aria-label="Mobile number" />
            <button className="btn btn-sm" disabled={test.isPending || testPhone.replace(/\D/g, '').length < 10}>
              Send test
            </button>
          </form>
        )}
      </div>
    </section>
  );
}

function TemplateRow(props: { name: string; purpose: string; category: string; status: WaTemplateInfo['status']; open: boolean; onToggle: () => void; children: React.ReactNode }) {
  return (
    <>
      <tr>
        <td className="cell-strong">
          <code>{props.name}</code>
        </td>
        <td className="hide-sm">{props.purpose}</td>
        <td className="muted hide-sm">{props.category ? props.category[0].toUpperCase() + props.category.slice(1) : '–'}</td>
        <td>
          <StateText status={props.status} />
        </td>
        <td className="num">
          <button className="link-btn" onClick={props.onToggle} aria-expanded={props.open}>
            {props.open ? 'Hide' : 'Text'}
          </button>
        </td>
      </tr>
      {props.open && (
        <tr className="wa-detail">
          <td colSpan={5}>
            <div className="subtle">{props.purpose} · {props.category}</div>
            {props.children}
          </td>
        </tr>
      )}
    </>
  );
}

function Offers({ s }: { s: WaStatus }) {
  const options = s.templates.filter((t) => t.status === 'approved' && !REQUIRED.has(t.name));
  const [key, setKey] = useState('');
  const t = options.find((o) => `${o.name}:${o.language}` === key) ?? options[0];
  const [params, setParams] = useState<Record<number, WaParam>>({});
  const [audience, setAudience] = useState<WaAudience>('opted_in');
  const [days, setDays] = useState(60);
  const [confirming, setConfirming] = useState(false);
  const count = useWaAudience(audience, days);
  const { data: past } = useWaBroadcasts();
  const send = useWaCreateBroadcast();
  const toast = useToast();

  const paramList: WaParam[] = t ? Array.from({ length: t.variables }, (_, i) => params[i] ?? (i === 0 ? { type: 'first_name' } : { type: 'text', value: '' })) : [];
  const ready = !!t && s.configured && paramList.every((p) => p.type === 'first_name' || p.value.trim()) && (count.data?.count ?? 0) > 0;

  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Offers</h2>
      </div>
      <div className="card-body">
        {options.length === 0 ? (
          <p className="subtle">
            To send an offer, create a Marketing template in WhatsApp Manager (for example a festive discount) and refresh templates once Meta approves it. Offers only go
            to customers who agreed to them: {fmtNumber(s.counts.opted_in)} so far.
          </p>
        ) : (
          <div className="wa-offer">
            <div className="field">
              <label htmlFor="wa-template">Template</label>
              <select
                id="wa-template"
                className="select"
                value={t ? `${t.name}:${t.language}` : ''}
                onChange={(e) => {
                  setKey(e.target.value);
                  setParams({});
                }}
              >
                {options.map((o) => (
                  <option key={`${o.name}:${o.language}`} value={`${o.name}:${o.language}`}>
                    {o.name} ({o.language})
                  </option>
                ))}
              </select>
              {t && <pre className="payload wa-body">{t.body}</pre>}
            </div>
            {paramList.map((p, i) => (
              <div className="field" key={i}>
                <label htmlFor={`wa-p${i}`}>{`{{${i + 1}}}`}</label>
                <div className="wa-param">
                  <select
                    className="select"
                    aria-label={`What goes in {{${i + 1}}}`}
                    value={p.type}
                    onChange={(e) => setParams({ ...params, [i]: e.target.value === 'first_name' ? { type: 'first_name' } : { type: 'text', value: '' } })}
                  >
                    <option value="first_name">Customer's first name</option>
                    <option value="text">Text</option>
                  </select>
                  {p.type === 'text' && (
                    <input id={`wa-p${i}`} className="input" value={p.value} maxLength={500} onChange={(e) => setParams({ ...params, [i]: { type: 'text', value: e.target.value } })} />
                  )}
                </div>
              </div>
            ))}
            <div className="field">
              <label>Send to</label>
              <div className="wa-param">
                <div className="seg" role="group" aria-label="Audience">
                  <button type="button" aria-pressed={audience === 'opted_in'} onClick={() => setAudience('opted_in')}>
                    Everyone who agreed
                  </button>
                  <button type="button" aria-pressed={audience === 'lapsed'} onClick={() => setAudience('lapsed')}>
                    Haven't ordered lately
                  </button>
                </div>
                {audience === 'lapsed' && (
                  <label className="wa-setting subtle">
                    No order in
                    <input className="input input-num" inputMode="numeric" value={days} onChange={(e) => setDays(Math.max(7, Math.min(730, Number(e.target.value) || 7)))} />
                    days
                  </label>
                )}
              </div>
              <div className="subtle">
                {count.data ? `${fmtNumber(count.data.count)} customer${count.data.count === 1 ? '' : 's'} who agreed to offers` : 'Counting…'}
              </div>
            </div>
            <div>
              <button className="btn btn-primary" disabled={!ready || send.isPending} onClick={() => setConfirming(true)}>
                Send offer
              </button>
            </div>
          </div>
        )}

        {!!past?.length && (
          <div className="table-wrap wa-past">
            <table className="table">
              <thead>
                <tr>
                  <th>Sent</th>
                  <th>Template</th>
                  <th className="num">To</th>
                  <th className="num">Delivered</th>
                  <th className="num">Read</th>
                  <th className="num">Failed</th>
                </tr>
              </thead>
              <tbody>
                {past.map((b) => (
                  <tr key={b.id}>
                    <td>{fmtDate(b.created_at)}</td>
                    <td>
                      <code>{b.template}</code>
                      <div className="subtle">{b.audience === 'lapsed' ? `No order in ${b.days} days` : 'Everyone who agreed'}</div>
                    </td>
                    <td className="num">{fmtNumber(b.recipients)}</td>
                    <td className="num">{fmtNumber(b.delivered)}</td>
                    <td className="num">{fmtNumber(b.read)}</td>
                    <td className="num">{fmtNumber(b.failed)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {confirming && t && (
        <Modal
          title="Send this offer?"
          onClose={() => setConfirming(false)}
          footer={
            <>
              <button className="btn" onClick={() => setConfirming(false)}>
                Cancel
              </button>
              <button
                className="btn btn-primary"
                disabled={send.isPending}
                onClick={() =>
                  send.mutate(
                    { template: t.name, language: t.language, params: paramList, audience, days: audience === 'lapsed' ? days : undefined },
                    {
                      onSuccess: (b) => {
                        toast(`Sending to ${fmtNumber(b.recipients)} customers`);
                        setConfirming(false);
                      },
                      onError: (e) => toast(e.message),
                    },
                  )
                }
              >
                Send to {fmtNumber(count.data?.count ?? 0)}
              </button>
            </>
          }
        >
          <p>
            <code>{t.name}</code> goes to {fmtNumber(count.data?.count ?? 0)} customers who agreed to offers on WhatsApp. Meta charges for each marketing message
            delivered. This can't be undone.
          </p>
        </Modal>
      )}
    </section>
  );
}

function Consent({ s }: { s: WaStatus }) {
  const [filter, setFilter] = useState<'opted_in' | 'opted_out'>('opted_in');
  const { data: list } = useWaContacts(filter);
  const set = useWaSetOptIn();
  const toast = useToast();
  const [phone, setPhone] = useState('');
  const [name, setName] = useState('');

  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Who agreed to offers</h2>
        <div className="seg" role="group" aria-label="Show">
          <button type="button" aria-pressed={filter === 'opted_in'} onClick={() => setFilter('opted_in')}>
            Agreed <span className="subtle">{fmtNumber(s.counts.opted_in)}</span>
          </button>
          <button type="button" aria-pressed={filter === 'opted_out'} onClick={() => setFilter('opted_out')}>
            Opted out <span className="subtle">{fmtNumber(s.counts.opted_out)}</span>
          </button>
        </div>
      </div>
      <div className="card-body">
        <form
          className="wa-test"
          onSubmit={(e) => {
            e.preventDefault();
            set.mutate(
              { phone, name: name || null, opt_in: true },
              {
                onSuccess: () => {
                  toast('Recorded');
                  setPhone('');
                  setName('');
                },
                onError: (err) => toast(err.message),
              },
            );
          }}
        >
          <span className="field-label">Add someone who said yes</span>
          <input className="input" placeholder="Mobile number" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} aria-label="Mobile number" />
          <input className="input" placeholder="Name" value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" />
          <button className="btn btn-sm" disabled={set.isPending || phone.replace(/\D/g, '').length < 10}>
            Add
          </button>
        </form>
        <p className="subtle">Only add customers who told you they want offers on WhatsApp. You can also record it on a lead or an order.</p>
        {list?.length === 0 ? (
          <p className="subtle wa-none">{filter === 'opted_in' ? 'Nobody yet.' : 'Nobody has opted out.'}</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>{filter === 'opted_in' ? 'Agreed' : 'Opted out'}</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {list?.map((c) => (
                  <tr key={c.phone}>
                    <td>
                      <div className="cell-strong">{c.name ?? c.phone}</div>
                      {c.name && <div className="subtle num">{c.phone}</div>}
                    </td>
                    <td>
                      {filter === 'opted_in'
                        ? `${fmtDate(c.opt_in_at)}${c.opt_in_source === 'app' ? '' : ' on WhatsApp'}`
                        : `${fmtDate(c.opted_out_at ?? c.marketing_opted_out_at)} · ${c.opted_out_at ? 'all messages' : 'offers only'}`}
                    </td>
                    <td className="num">
                      {filter === 'opted_in' && (
                        <button className="link-btn" disabled={set.isPending} onClick={() => set.mutate({ phone: c.phone, opt_in: false }, { onSuccess: () => toast('Removed') })}>
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

function Messages() {
  const [filter, setFilter] = useState<'' | 'problems'>('');
  const { data: list } = useWaMessages(filter);
  return (
    <section className="card wa-card">
      <div className="card-header">
        <h2>Recent messages</h2>
        <div className="seg" role="group" aria-label="Show">
          <button type="button" aria-pressed={filter === ''} onClick={() => setFilter('')}>
            All
          </button>
          <button type="button" aria-pressed={filter === 'problems'} onClick={() => setFilter('problems')}>
            Not sent
          </button>
        </div>
      </div>
      <div className="card-body">
        {list?.length === 0 ? (
          <p className="subtle wa-none">No messages yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>When</th>
                  <th>Customer</th>
                  <th>Message</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {list?.map((m) => (
                  <tr key={m.id}>
                    <td className="muted">{fmtRelative(m.sent_at ?? m.created_at)}</td>
                    <td>
                      <div className="cell-strong">{m.name ?? '–'}</div>
                      <div className="subtle num">{m.phone ?? 'No mobile number'}</div>
                    </td>
                    <td>
                      {WA_EVENT_LABELS[m.event] ?? m.event}
                      {m.order_number && (
                        <div className="subtle">
                          <Link to={`/orders?order=${m.order_id}`}>Order {m.order_number}</Link>
                        </div>
                      )}
                    </td>
                    <td>
                      <span className={`stage-text wa-${m.status}`}>{WA_STATUS_LABELS[m.status]}</span>
                      {m.error && (m.status === 'failed' || m.status === 'skipped') && <div className="subtle">{m.error}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
