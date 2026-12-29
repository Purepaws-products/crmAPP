// Insights → Segments: who the customers are, a message to one group, and whether it made a difference.
import { useState } from 'react';
import { useSegments, useStartCampaign, useWaStatus } from '../api.ts';
import { fmtCurrency } from '../format.ts';
import { Share } from './Bars.tsx';
import { SEGMENT_INFO, type SegmentCampaign, type SegmentChannel, type SegmentKey } from '../../shared/segments.ts';

const money = (n: number) => fmtCurrency(Math.round(n));
const CHANNELS: Record<SegmentChannel, string> = { whatsapp: 'WhatsApp', email: 'Email', ads: 'Ad list (Meta or Google)' };
const VERDICTS: Record<SegmentCampaign['verdict'], string> = {
  no_holdout: 'Nobody was left out, so there is nothing to compare with.',
  too_small: 'Too small to tell yet.',
  no_difference: 'No clear difference: the gap could easily be chance.',
  better: 'The message helped: more of them ordered than of those left out.',
  worse: 'Those left out ordered more: the message did not help.',
};

export function SegmentsTab() {
  const { data: r, error } = useSegments();
  const [to, setTo] = useState<SegmentKey | null>(null);
  if (error) return <div className="empty">{error.message}</div>;
  if (!r) return <div className="loading">Loading…</div>;
  return (
    <>
      <section className="card biz-card">
        <div className="card-header">
          <h2>Segments</h2>
        </div>
        <div className="card-body">
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Segment</th>
                  <th className="right">People</th>
                  <th className="right hide-sm">Bought</th>
                  <th className="right hide-sm">WhatsApp</th>
                  <th className="right hide-sm">Email</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {r.segments.map((s) => (
                  <tr key={s.key}>
                    <td>
                      <strong>{SEGMENT_INFO[s.key].label}</strong>
                      <div className="subtle">
                        {SEGMENT_INFO[s.key].rule}. {SEGMENT_INFO[s.key].idea}
                      </div>
                    </td>
                    <td className="right num">
                      {s.customers}
                      <Share value={s.customers} of={r.segments.reduce((a, x) => a + x.customers, 0)} />
                    </td>
                    <td className="right num hide-sm">
                      {money(s.revenue)}
                      <Share value={s.revenue} of={r.segments.reduce((a, x) => a + x.revenue, 0)} />
                    </td>
                    <td className="right num hide-sm">{s.whatsapp}</td>
                    <td className="right num hide-sm">{s.email}</td>
                    <td className="right">
                      <button className="btn btn-sm" disabled={!s.customers} onClick={() => setTo(s.key)}>
                        Message
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="subtle">WhatsApp counts only people who agreed to offers there. Every segment is also a customer list you can send to Meta and Google from Marketing.</p>
        </div>
      </section>

      {to && <CampaignForm key={to} segment={to} onDone={() => setTo(null)} />}

      {r.campaigns.length > 0 && (
        <section className="card biz-card">
          <div className="card-header">
            <h2>Did it work?</h2>
          </div>
          <div className="card-body">
            {r.campaigns.map((c) => (
              <div key={c.id}>
                <h3>
                  {c.name} <span className="subtle">· {SEGMENT_INFO[c.segment].label} · {CHANNELS[c.channel]} · day {c.days} of 30</span>
                </h3>
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>Group</th>
                        <th className="right">People</th>
                        <th className="right">Ordered</th>
                        <th className="right">Margin each</th>
                      </tr>
                    </thead>
                    <tbody>
                      {[['Messaged', c.messaged] as const, ['Left out', c.held_out] as const].map(([label, g]) => (
                        <tr key={label}>
                          <td>{label}</td>
                          <td className="right num">{g.people}</td>
                          <td className="right num">{g.people ? `${g.ordered_pct}% (${g.ordered})` : '–'}</td>
                          <td className="right num">{g.people ? fmtCurrency(g.value_per_person) : '–'}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="subtle">
                  {VERDICTS[c.verdict]}
                  {c.channel !== 'ads' && ` ${c.sent} sent${c.waiting ? `, ${c.waiting} waiting` : ''}${c.failed ? `, ${c.failed} not sent` : ''}.`}
                </p>
              </div>
            ))}
          </div>
        </section>
      )}
    </>
  );
}

function CampaignForm({ segment, onDone }: { segment: SegmentKey; onDone: () => void }) {
  const start = useStartCampaign();
  const { data: wa } = useWaStatus();
  const templates = (wa?.templates ?? []).filter((t) => t.status === 'approved' && t.category.toLowerCase() === 'marketing');
  const [channel, setChannel] = useState<SegmentChannel>('email');
  const [name, setName] = useState(`${SEGMENT_INFO[segment].label} ${new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`);
  const [holdout, setHoldout] = useState(20);
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('Hi {{first_name}},\n\n');
  const [picked, setPicked] = useState('');
  const [values, setValues] = useState<string[]>([]);
  const template = templates.find((t) => `${t.name}|${t.language}` === picked);
  return (
    <form
      className="card biz-card"
      onSubmit={(e) => {
        e.preventDefault();
        if (channel !== 'ads' && !window.confirm(`Send this to the ${SEGMENT_INFO[segment].label} segment now?`)) return;
        start.mutate(
          {
            name,
            segment,
            channel,
            holdout_pct: holdout,
            template: template?.name,
            language: template?.language,
            // The first blank is the first name unless something else is typed.
            params: Array.from({ length: template?.variables ?? 0 }, (_, i) => (i === 0 && !values[0] ? { type: 'first_name' as const, value: '' } : { type: 'text' as const, value: values[i] ?? '' })),
            subject,
            body,
            button_label: 'Shop now',
          },
          { onSuccess: onDone },
        );
      }}
    >
      <div className="card-header">
        <h2>Message: {SEGMENT_INFO[segment].label}</h2>
        <button type="button" className="btn btn-sm" onClick={onDone}>
          Close
        </button>
      </div>
      <div className="card-body">
        <label className="field">
          <span>Name</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} required />
        </label>
        <label className="field">
          <span>Send by</span>
          <select className="select" value={channel} onChange={(e) => setChannel(e.target.value as SegmentChannel)}>
            {Object.entries(CHANNELS).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span>Leave out to compare (%)</span>
          <input className="input" type="number" min={0} max={50} value={holdout} onChange={(e) => setHoldout(Number(e.target.value))} />
        </label>
        {channel === 'email' && (
          <>
            <label className="field">
              <span>Subject</span>
              <input className="input" value={subject} onChange={(e) => setSubject(e.target.value)} required />
            </label>
            <label className="field">
              <span>Email</span>
              <textarea className="textarea" rows={6} value={body} onChange={(e) => setBody(e.target.value)} required />
            </label>
            <p className="subtle">Goes out in sending hours, about 40 a day, with an unsubscribe link.</p>
          </>
        )}
        {channel === 'whatsapp' && (
          <>
            <label className="field">
              <span>Template</span>
              <select className="select" value={picked} onChange={(e) => (setPicked(e.target.value), setValues([]))} required>
                <option value="">{templates.length ? 'Choose…' : 'No approved marketing templates'}</option>
                {templates.map((t) => (
                  <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>
                    {t.name} ({t.language})
                  </option>
                ))}
              </select>
            </label>
            {template && <p className="subtle">{template.body}</p>}
            {Array.from({ length: template?.variables ?? 0 }, (_, i) => (
              <label key={i} className="field">
                <span>{`{{${i + 1}}}`}</span>
                <input className="input" value={values[i] ?? ''} placeholder={i === 0 ? 'First name' : ''} required={i > 0} onChange={(e) => setValues((v) => Object.assign([...v], { [i]: e.target.value }))} />
              </label>
            ))}
          </>
        )}
        {channel === 'ads' && <p className="subtle">Saves who is left out. Then send the "Segment: …" list to Meta or Google from Marketing and point an ad at it.</p>}
        {start.error && <p className="form-error">{start.error.message}</p>}
        <button className="btn btn-primary" disabled={start.isPending}>
          {channel === 'ads' ? 'Start comparison' : 'Send'}
        </button>
      </div>
    </form>
  );
}
