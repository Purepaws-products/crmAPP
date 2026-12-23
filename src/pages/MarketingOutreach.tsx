// Ads page, step 3: the Monday report and alerts, and customer lists sent to Meta.
import { useEffect, useState } from 'react';
import { Mail, Users } from 'lucide-react';
import { useAdReport, useAudiences, useGoogleAudiences, useSaveAdReport, useSendAudience, useSendGoogleAudience, useSendTestAdReport } from '../api.ts';
import { fmtNumber, fmtRelative } from '../format.ts';
import { useToast } from '../components/Toast.tsx';

const list = (s: string) => s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean);

export function WeeklyReport() {
  const q = useAdReport();
  const save = useSaveAdReport();
  const test = useSendTestAdReport();
  const toast = useToast();
  const r = q.data;
  const [emails, setEmails] = useState('');
  const [phones, setPhones] = useState('');
  const [alerts, setAlerts] = useState(true);
  useEffect(() => {
    if (!r) return;
    setEmails(r.emails.join(', '));
    setPhones(r.phones.join(', '));
    setAlerts(r.alerts);
  }, [r]);
  if (!r) return null;

  const submit = (enabled: boolean) =>
    save.mutate(
      { enabled, emails: list(emails), phones: list(phones), alerts },
      { onSuccess: (s) => toast(s.enabled ? 'Weekly report on' : 'Weekly report off'), onError: (e) => toast(e.message) },
    );
  const tpl = r.whatsapp_template;

  return (
    <div className="card">
      <div className="card-header">
        <h2><Mail aria-hidden style={{ width: 18, height: 18 }} /> Monday report</h2>
        <span className={`badge${r.enabled ? ' won' : ''}`}>{r.enabled ? 'On' : 'Off'}</span>
      </div>
      <div className="card-body report-form">
        <p className="subtle">
          Every Monday after 9:00: last week's spend, store orders, cost per order, the best and worst ad, and one thing to do.
          {r.last_sent_week && ` Last sent for the week of ${r.last_sent_week}.`}
        </p>
        <label className="field">
          <span>Email to</span>
          <input className="input" type="text" placeholder="you@example.com" value={emails} onChange={(e) => setEmails(e.target.value)} />
          {!r.email_ready && <small className="warn">Email sending isn't set up on the server (Resend).</small>}
        </label>
        <label className="field">
          <span>WhatsApp to</span>
          <input className="input" type="text" placeholder="98470 12345" value={phones} onChange={(e) => setPhones(e.target.value)} />
          {!r.whatsapp_ready ? (
            <small className="warn">WhatsApp isn't connected on the server.</small>
          ) : tpl !== 'APPROVED' ? (
            <small className="subtle">
              {tpl ? `Meta is reviewing the report message (${tpl.toLowerCase()}).` : 'The report message needs Meta’s approval first: WhatsApp → Templates → Submit missing templates.'} Until then, WhatsApp copies wait in the queue.
            </small>
          ) : null}
        </label>
        <label className="check">
          <input type="checkbox" checked={alerts} onChange={(e) => setAlerts(e.target.checked)} /> Also send overspend alerts as they appear
        </label>
        <div className="btn-row">
          <button className="btn btn-primary" disabled={save.isPending} onClick={() => submit(true)}>{r.enabled ? 'Save' : 'Turn on'}</button>
          {r.enabled && <button className="btn" disabled={save.isPending} onClick={() => submit(false)}>Turn off</button>}
          <button
            className="btn"
            disabled={test.isPending || (!r.emails.length && !r.phones.length)}
            onClick={() => test.mutate(undefined, { onSuccess: (x) => toast(`Sent to ${x.sent.length ? x.sent.join(', ') : 'nobody'}`), onError: (e) => toast(e.message) })}
          >
            {test.isPending ? 'Sending…' : 'Send last week’s now'}
          </button>
        </div>
      </div>
    </div>
  );
}

export function CustomerLists() {
  const q = useAudiences();
  const send = useSendAudience();
  const toast = useToast();
  if (!q.data) return null;
  const all = q.data.find((a) => a.key === 'all_buyers');
  const run = (key: Parameters<typeof send.mutate>[0], done: string) => send.mutate(key, { onSuccess: () => toast(done), onError: (e) => toast(e.message) });

  return (
    <div className="card">
      <div className="card-header">
        <h2><Users aria-hidden style={{ width: 18, height: 18 }} /> Customer lists for Meta</h2>
        <span className="subtle hide-sm">Refreshed weekly once sent</span>
      </div>
      <div className="card-body">
        <p className="subtle">
          Send your buyers to Meta so ads can win back past customers or find people like them. Emails and phone numbers are scrambled (hashed) before they leave the CRM; Meta matches them to accounts and doesn't keep the list.
        </p>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>List</th>
              <th className="right">People</th>
              <th>In Meta</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {q.data.map((a) => (
              <tr key={a.key}>
                <td><span className="cell-primary">{a.label}</span></td>
                <td className="right num">{fmtNumber(a.people)}</td>
                <td>{a.sent_at ? <span className="cell-secondary">{fmtNumber(a.sent ?? 0)} sent {fmtRelative(a.sent_at)}</span> : <span className="subtle">Not sent</span>}</td>
                <td className="right">
                  <button className="btn btn-sm" disabled={send.isPending || !a.people} onClick={() => run(a.key, `${a.label} sent to Meta`)}>
                    {a.sent_at ? 'Send again' : 'Send to Meta'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card-foot">
        {all?.lookalike_id ? (
          <span className="subtle">Lookalike made: "people like our buyers (1% India)". Pick it as the audience when you create an ad set.</span>
        ) : (
          <span className="btn-row">
            <span className="subtle">A lookalike is the 1% of people in India most like your buyers. Meta needs at least 100 matched buyers.</span>
            <button className="btn btn-sm" disabled={send.isPending || !all?.sent_at} onClick={() => run('lookalike', 'Lookalike audience created in Meta')}>
              Make a lookalike
            </button>
          </span>
        )}
      </div>
    </div>
  );
}

/** The same lists for Google (Customer Match): bid more for past buyers, or win lapsed ones back. */
export function GoogleCustomerLists() {
  const q = useGoogleAudiences();
  const send = useSendGoogleAudience();
  const toast = useToast();
  if (!q.data) return null;
  return (
    <div className="card">
      <div className="card-header">
        <h2><Users aria-hidden style={{ width: 18, height: 18 }} /> Customer lists for Google</h2>
        <span className="subtle hide-sm">Refreshed weekly once sent</span>
      </div>
      <div className="card-body">
        <p className="subtle">
          Send your buyers to Google so Search and YouTube ads can bid more for past customers or win old ones back. Emails and phone numbers are scrambled (hashed) before they leave the CRM. Google has no lookalikes for Search: add a list to a campaign under Audiences, as "Observation", to see and bid on past buyers.
        </p>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>List</th><th className="right">People</th><th>In Google</th><th /></tr></thead>
          <tbody>
            {q.data.map((a) => (
              <tr key={a.key}>
                <td><span className="cell-primary">{a.label}</span></td>
                <td className="right num">{fmtNumber(a.people)}</td>
                <td>{a.sent_at ? <span className="cell-secondary">{fmtNumber(a.sent ?? 0)} sent {fmtRelative(a.sent_at)}</span> : <span className="subtle">Not sent</span>}</td>
                <td className="right">
                  <button className="btn btn-sm" disabled={send.isPending || !a.people} onClick={() => send.mutate(a.key, { onSuccess: () => toast(`${a.label} sent to Google`), onError: (e) => toast(e.message) })}>
                    {a.sent_at ? 'Send again' : 'Send to Google'}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="card-foot subtle">Google needs at least 100 matched people before it uses a list, and takes up to 48 hours to match them.</div>
    </div>
  );
}
