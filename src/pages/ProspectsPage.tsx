// Prospects: find businesses to sell to, email them from Gmail, answer their replies, book
// meetings, and see how customers buy.
import { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { CalendarPlus, ExternalLink, Mail, Play, Search, Send, Sparkles } from 'lucide-react';
import {
  useAnalyseBuyers,
  useBookMeeting,
  useBuyers,
  useCampaigns,
  useDismissReply,
  useGmailConnect,
  useGmailDisconnect,
  useMeetings,
  useOutreachRun,
  usePlacesCheck,
  useOutreachSettings,
  useOutreachStatus,
  useProspectSearch,
  useProspectSkip,
  useProspects,
  useProspectsToLeads,
  useReplies,
  useSaveCampaign,
  useSendReply,
} from '../api.ts';
import { useToast } from '../components/Toast.tsx';
import { fmtCurrency, fmtRelative } from '../format.ts';
import {
  PROSPECT_CATEGORIES,
  PROSPECT_CATEGORY_LABELS,
  REPLY_KIND_LABELS,
  type OutreachReply,
  type OutreachSettings,
  type OutreachStep,
  type ProspectCategory,
} from '../../shared/prospects.ts';

const TABS = [
  ['find', 'Find businesses'],
  ['outreach', 'Outreach emails'],
  ['replies', 'Replies & meetings'],
  ['buyers', 'How customers buy'],
  ['setup', 'Setup'],
] as const;
type Tab = (typeof TABS)[number][0];

const slotText = (iso: string) => new Date(iso).toLocaleString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Kolkata' });

export function ProspectsPage() {
  const [params, setParams] = useSearchParams();
  const tab = (TABS.find(([k]) => k === params.get('tab'))?.[0] ?? 'find') as Tab;
  const status = useOutreachStatus().data;
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Prospects</h1>
          <p className="muted">Shops, chains and gyms to sell to, the emails to them, and what your buyers do</p>
        </div>
        <div className="seg" role="group" aria-label="Section" style={{ flexWrap: 'wrap' }}>
          {TABS.map(([k, label]) => (
            <button key={k} aria-pressed={tab === k} onClick={() => setParams({ tab: k })}>
              {label}
              {k === 'replies' && status?.replies_waiting ? ` (${status.replies_waiting})` : ''}
            </button>
          ))}
        </div>
      </div>
      {status && !status.gmail.connected && tab !== 'setup' && tab !== 'buyers' && (
        <div className="card biz-card biz-note">
          Connect Gmail on the <button className="link-btn" onClick={() => setParams({ tab: 'setup' })}>Setup</button> tab to send outreach emails and read replies. Finding businesses works without it.
        </div>
      )}
      {tab === 'find' && <FindTab />}
      {tab === 'outreach' && <OutreachTab />}
      {tab === 'replies' && <RepliesTab />}
      {tab === 'buyers' && <BuyersTab />}
      {tab === 'setup' && <SetupTab />}
    </>
  );
}

// ---------- find ----------

function FindTab() {
  const status = useOutreachStatus().data;
  const search = useProspectSearch();
  const toLeads = useProspectsToLeads();
  const skip = useProspectSkip();
  const campaigns = useCampaigns().data ?? [];
  const toast = useToast();
  const [category, setCategory] = useState<ProspectCategory>('imported');
  const [query, setQuery] = useState('');
  const [place, setPlace] = useState('');
  const [filter, setFilter] = useState<{ status: string; category: string; q: string }>({ status: 'new', category: '', q: '' });
  const [picked, setPicked] = useState<Set<number>>(new Set());
  const [campaign, setCampaign] = useState<number | ''>('');
  const list = useProspects(filter);
  const rows = list.data?.prospects ?? [];
  useEffect(() => setPicked(new Set()), [filter]);
  const toggle = (id: number) => setPicked((p) => (p.has(id) ? (p.delete(id), new Set(p)) : new Set(p.add(id))));
  const ids = [...picked];

  return (
    <>
      <section className="card biz-card">
        <div className="card-header">
          <h2>Find businesses</h2>
          <span className="subtle">{status?.places ? 'Google Maps listings + the free map' : 'Free map only (add a Google Places key in Setup for far more shops)'}</span>
        </div>
        <form
          className="card-body"
          onSubmit={(e) => {
            e.preventDefault();
            search.mutate(
              { category, query: query || null, place },
              { onSuccess: (r) => toast(`${r.found} found, ${r.new} new${r.errors.length ? ` (${r.errors[0]})` : ''}`), onError: (err) => toast(err.message) },
            );
          }}
        >
          <div className="biz-inline">
            <select className="input" value={category} onChange={(e) => setCategory(e.target.value as ProspectCategory)} aria-label="Kind of business">
              {PROSPECT_CATEGORIES.map((c) => (
                <option key={c} value={c}>{PROSPECT_CATEGORY_LABELS[c]}</option>
              ))}
            </select>
            <input className="input" style={{ flex: '1 1 200px' }} placeholder={category === 'custom' ? 'What to look for, e.g. protein snacks shop' : 'Optional: other words, e.g. organic store'} value={query} onChange={(e) => setQuery(e.target.value)} />
            <input className="input" style={{ flex: '1 1 200px' }} required placeholder="City or area, e.g. Bengaluru or Dubai, UAE" value={place} onChange={(e) => setPlace(e.target.value)} />
            <button className="btn btn-primary" disabled={search.isPending || !place.trim()}>
              <Search size={16} aria-hidden /> {search.isPending ? 'Searching…' : 'Search'}
            </button>
          </div>
          <p className="subtle">
            Chain stores score higher when several branches turn up. Contact emails are looked up on each shop's own website in the background (a few a minute). Big
            supermarket chains buy at head office: once one looks right, find its buying team on LinkedIn or the chain's website.
          </p>
        </form>
      </section>

      <section className="card biz-card">
        <div className="card-header">
          <h2>Found ({rows.length})</h2>
          <div className="biz-inline">
            <select className="input" value={filter.status} onChange={(e) => setFilter({ ...filter, status: e.target.value })} aria-label="Show">
              <option value="new">Not added yet</option>
              <option value="lead">Added to leads</option>
              <option value="skipped">Skipped</option>
              <option value="">All</option>
            </select>
            <select className="input" value={filter.category} onChange={(e) => setFilter({ ...filter, category: e.target.value })} aria-label="Kind">
              <option value="">Every kind</option>
              {PROSPECT_CATEGORIES.map((c) => (
                <option key={c} value={c}>{PROSPECT_CATEGORY_LABELS[c]}</option>
              ))}
            </select>
            <input className="input" placeholder="Name or city" value={filter.q} onChange={(e) => setFilter({ ...filter, q: e.target.value })} />
          </div>
        </div>
        <div className="card-body">
          {ids.length > 0 && (
            <div className="biz-inline">
              <strong>{ids.length} picked</strong>
              <select className="input" value={campaign} onChange={(e) => setCampaign(e.target.value ? Number(e.target.value) : '')} aria-label="Start emails">
                <option value="">Add to leads only</option>
                {campaigns.filter((c) => c.status === 'active').map((c) => (
                  <option key={c.id} value={c.id}>Add and start “{c.name}”</option>
                ))}
              </select>
              <button
                className="btn btn-primary btn-sm"
                disabled={toLeads.isPending}
                onClick={() =>
                  toLeads.mutate(
                    { ids, campaign_id: campaign || undefined },
                    {
                      onSuccess: (r) => (setPicked(new Set()), toast(`${r.leads} added to leads${r.enrolled ? `, ${r.enrolled.added} in the emails${r.enrolled.skipped.length ? ` (${r.enrolled.skipped.length} skipped: ${r.enrolled.skipped[0]})` : ''}` : ''}`)),
                      onError: (e) => toast(e.message),
                    },
                  )
                }
              >
                Add to leads
              </button>
              <button className="btn btn-sm" onClick={() => skip.mutate({ ids, skip: filter.status !== 'skipped' }, { onSuccess: () => setPicked(new Set()) })}>
                {filter.status === 'skipped' ? 'Bring back' : 'Skip'}
              </button>
            </div>
          )}
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th style={{ width: 32 }}>
                    <input type="checkbox" aria-label="Pick all" checked={rows.length > 0 && rows.every((r) => picked.has(r.id))} onChange={(e) => setPicked(new Set(e.target.checked ? rows.filter((r) => r.status !== 'lead').map((r) => r.id) : []))} />
                  </th>
                  <th>Business</th>
                  <th className="hide-sm">Contact</th>
                  <th className="right">Rating</th>
                  <th className="right">Fit</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((p) => (
                  <tr key={p.id}>
                    <td>{p.status !== 'lead' && <input type="checkbox" aria-label={`Pick ${p.name}`} checked={picked.has(p.id)} onChange={() => toggle(p.id)} />}</td>
                    <td>
                      <span className="cell-primary">{p.name}</span>
                      <div className="cell-secondary">
                        {PROSPECT_CATEGORY_LABELS[p.category]} · {p.address ?? p.city ?? ''}
                        {p.status === 'lead' && p.lead_id && <> · <Link to={`/leads?lead=${p.lead_id}`}>lead</Link></>}
                      </div>
                    </td>
                    <td className="hide-sm">
                      <div>{p.email ?? (p.website && !p.email_checked_at ? <span className="subtle">looking for email…</span> : <span className="subtle">no email</span>)}</div>
                      <div className="cell-secondary">
                        {p.phone ?? ''}
                        {p.website && (
                          <> · <a href={p.website} target="_blank" rel="noreferrer">website <ExternalLink size={12} aria-hidden /></a></>
                        )}
                      </div>
                    </td>
                    <td className="right num">{p.rating != null ? `${p.rating} (${p.reviews ?? 0})` : '–'}</td>
                    <td className="right num">{p.score}</td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr>
                    <td colSpan={5} className="subtle">{list.isLoading ? 'Loading…' : 'Nothing here yet. Search above.'}</td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </>
  );
}

// ---------- outreach ----------

function OutreachTab() {
  const campaigns = useCampaigns().data;
  const status = useOutreachStatus().data;
  const run = useOutreachRun();
  const toast = useToast();
  const [open, setOpen] = useState<number | null>(null);
  if (!campaigns || !status) return <div className="loading">Loading…</div>;
  return (
    <>
      <section className="card biz-card">
        <div className="card-header">
          <h2>Outreach emails</h2>
          <button className="btn btn-sm" disabled={!status.gmail.connected || run.isPending} onClick={() => run.mutate(undefined, { onSuccess: (r) => toast(`${r.sent} sent, ${r.replies} new replies`), onError: (e) => toast(e.message) })}>
            <Play size={14} aria-hidden /> Run now
          </button>
        </div>
        <div className="card-body">
          <p className="subtle">
            Sent from {status.gmail.email ?? 'your Gmail'} {status.settings.start_hour}:00–{status.settings.end_hour}:00 India time, Monday to Saturday, at most {status.settings.daily_limit} a day
            ({status.sent_today} today) and one every 2 minutes. {status.queued} businesses are in a sequence. A reply stops it; “stop” takes them off for good. Start a
            sequence from the Find businesses tab.
          </p>
          {campaigns.map((c) => (
            <div key={c.id} className="biz-po">
              <div className="biz-inline">
                <strong>{c.name}</strong>
                <span className="subtle">
                  {c.status === 'paused' ? 'Paused · ' : ''}
                  {c.steps.length} emails · {c.enrolled} started · {c.active} going · {c.replied} replied
                </span>
                <button className="btn btn-sm" onClick={() => setOpen(open === c.id ? null : c.id)}>{open === c.id ? 'Close' : 'Edit'}</button>
              </div>
              {open === c.id && <CampaignEditor id={c.id} name={c.name} status={c.status} steps={c.steps} onDone={() => setOpen(null)} />}
            </div>
          ))}
        </div>
      </section>
    </>
  );
}

function CampaignEditor(p: { id: number; name: string; status: 'active' | 'paused'; steps: OutreachStep[]; onDone: () => void }) {
  const save = useSaveCampaign();
  const toast = useToast();
  const [name, setName] = useState(p.name);
  const [status, setStatus] = useState(p.status);
  const [steps, setSteps] = useState(p.steps);
  const set = (i: number, patch: Partial<OutreachStep>) => setSteps(steps.map((s, j) => (j === i ? { ...s, ...patch } : s)));
  return (
    <div className="biz-shop">
      <p className="subtle">{'{business}'} becomes the shop's name, {'{city_part}'} “ in Kochi”, and {'{sender}'} your signature. Later emails go in the same thread.</p>
      <div className="biz-inline">
        <input className="input" value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" />
        <label className="bot-check subtle">
          <input type="checkbox" checked={status === 'active'} onChange={(e) => setStatus(e.target.checked ? 'active' : 'paused')} /> Sending
        </label>
      </div>
      {steps.map((s, i) => (
        <div key={i} className="bot-faq" style={{ gridTemplateColumns: '90px minmax(0, 1fr)' }}>
          <label className="subtle">
            Day <input className="input input-num" type="number" min={0} max={90} value={s.day} disabled={i === 0} onChange={(e) => set(i, { day: Number(e.target.value) })} />
          </label>
          <div style={{ display: 'grid', gap: 6 }}>
            <input className="input" value={s.subject} onChange={(e) => set(i, { subject: e.target.value })} aria-label="Subject" />
            <textarea className="input" rows={6} value={s.body} onChange={(e) => set(i, { body: e.target.value })} aria-label="Email" />
          </div>
        </div>
      ))}
      <div className="biz-inline">
        {steps.length < 5 && <button className="btn btn-sm" onClick={() => setSteps([...steps, { day: (steps.at(-1)?.day ?? 0) + 5, subject: steps[0].subject, body: 'Hello,\n\n\n\n{sender}' }])}>Add an email</button>}
        {steps.length > 1 && <button className="btn btn-sm" onClick={() => setSteps(steps.slice(0, -1))}>Remove the last</button>}
        <button
          className="btn btn-primary btn-sm"
          disabled={save.isPending}
          onClick={() => save.mutate({ id: p.id, name, status, steps }, { onSuccess: () => (toast('Saved'), p.onDone()), onError: (e) => toast(e.message) })}
        >
          Save
        </button>
      </div>
    </div>
  );
}

// ---------- replies ----------

function RepliesTab() {
  const replies = useReplies().data;
  const meetings = useMeetings().data ?? [];
  const [all, setAll] = useState(false);
  if (!replies) return <div className="loading">Loading…</div>;
  const shown = all ? replies : replies.filter((r) => r.draft_status === 'pending' || (r.draft_status === 'none' && !['out_of_office', 'bounce', 'unsubscribe', 'not_interested'].includes(r.kind ?? '')));
  return (
    <>
      {meetings.length > 0 && (
        <section className="card biz-card">
          <div className="card-header"><h2>Meetings coming up</h2></div>
          <div className="card-body">
            {meetings.map((m) => (
              <div key={m.id} className="bot-unanswered">
                <span>{slotText(m.start_at)} · {m.company}</span>
                {m.link && <a className="btn btn-sm" href={m.link} target="_blank" rel="noreferrer">Join</a>}
              </div>
            ))}
          </div>
        </section>
      )}
      <section className="card biz-card">
        <div className="card-header">
          <h2>Replies</h2>
          <label className="bot-check subtle">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show all, including answered
          </label>
        </div>
        <div className="card-body">
          {!shown.length && <p className="subtle">No replies waiting for you.</p>}
          {shown.map((r) => <ReplyCard key={r.id} r={r} />)}
        </div>
      </section>
    </>
  );
}

function ReplyCard({ r }: { r: OutreachReply }) {
  const send = useSendReply();
  const dismiss = useDismissReply();
  const book = useBookMeeting();
  const toast = useToast();
  const [text, setText] = useState(r.draft ?? '');
  const [slot, setSlot] = useState(r.slots[0] ?? '');
  const [custom, setCustom] = useState('');
  return (
    <div className="biz-po" style={{ borderTop: '1px solid rgb(23 23 23 / 8%)', paddingTop: 12 }}>
      <div className="biz-inline">
        <strong>{r.company}</strong>
        <span className={`biz-status${['interested', 'prices', 'samples', 'meeting'].includes(r.kind ?? '') ? '' : ' subtle'}`}>{r.kind ? REPLY_KIND_LABELS[r.kind] : ''}</span>
        <span className="subtle">{fmtRelative(r.at)} · {r.stage}</span>
        <Link to={`/leads?lead=${r.lead_id}`} className="subtle">lead</Link>
      </div>
      {r.summary && <div className="subtle">{r.summary}</div>}
      <pre className="biz-pre">{r.body}</pre>
      {r.draft_status === 'pending' && (
        <>
          <div className="wa-auto-label">Drafted answer: edit, then send</div>
          <textarea className="input" rows={7} value={text} onChange={(e) => setText(e.target.value)} />
          <div className="biz-inline">
            <button className="btn btn-primary btn-sm" disabled={send.isPending} onClick={() => send.mutate({ id: r.id, text }, { onSuccess: () => toast('Sent'), onError: (e) => toast(e.message) })}>
              <Send size={14} aria-hidden /> Send
            </button>
            <button className="btn btn-sm" onClick={() => dismiss.mutate(r.id)}>I'll answer it myself</button>
          </div>
        </>
      )}
      {r.draft_status === 'sent' && <div className="subtle">Answered.</div>}
      {['meeting', 'interested', 'prices', 'samples'].includes(r.kind ?? '') && (
        <div className="biz-inline">
          <span className="subtle">Book a meeting:</span>
          {r.slots.length > 0 && (
            <select className="input" value={slot} onChange={(e) => setSlot(e.target.value)} aria-label="Time">
              {r.slots.map((s) => <option key={s} value={s}>{slotText(s)}</option>)}
              <option value="">Another time…</option>
            </select>
          )}
          {(!r.slots.length || !slot) && <input className="input" type="datetime-local" value={custom} onChange={(e) => setCustom(e.target.value)} aria-label="Another time" />}
          <button
            className="btn btn-sm"
            disabled={book.isPending || (!slot && !custom)}
            onClick={() =>
              book.mutate(
                { lead_id: r.lead_id, start: slot || new Date(`${custom}:00+05:30`).toISOString() },
                { onSuccess: (ev) => toast(ev.link ? 'Booked; Google sent the invite with a Meet link' : 'Booked'), onError: (e) => toast(e.message) },
              )
            }
          >
            <CalendarPlus size={14} aria-hidden /> Book and invite
          </button>
        </div>
      )}
    </div>
  );
}

// ---------- buyers ----------

function BuyersTab() {
  const q = useBuyers();
  const analyse = useAnalyseBuyers();
  const status = useOutreachStatus().data;
  const toast = useToast();
  const b = q.data;
  const peakHours = useMemo(() => (b ? [...b.hours].sort((x, y) => y.orders - x.orders).slice(0, 3).map((h) => `${h.hour}:00`) : []), [b]);
  if (!b) return <div className="loading">Loading…</div>;
  const maxDay = Math.max(1, ...b.weekdays.map((d) => d.orders));
  return (
    <>
      <section className="card biz-card">
        <div className="card-header">
          <h2>How customers buy</h2>
          <button className="btn btn-sm" disabled={!status?.claude || analyse.isPending || b.orders < 10} onClick={() => analyse.mutate(undefined, { onError: (e) => toast(e.message) })} title={status?.claude ? '' : 'Needs ANTHROPIC_API_KEY on the server'}>
            <Sparkles size={14} aria-hidden /> {analyse.isPending ? 'Claude is reading…' : 'Ask Claude why, and what to try'}
          </button>
        </div>
        <div className="card-body">
          <div className="stat-group">
            <div><span className="stat-value num">{b.customers}</span><span className="stat-label">Customers ({b.orders} orders)</span></div>
            <div><span className="stat-value num">{b.repeat_rate}%</span><span className="stat-label">Ordered again</span></div>
            <div><span className="stat-value num">{b.median_gap_days ?? '–'}</span><span className="stat-label">Days until they reorder</span></div>
            <div><span className="stat-value num">{fmtCurrency(b.basket.aov)}</span><span className="stat-label">Average order · {b.basket.avg_packs} packs</span></div>
          </div>
          <ul className="biz-findings">
            {b.findings.map((f) => <li key={f}>{f}</li>)}
          </ul>
          {analyse.data && (
            <div className="biz-po">
              <div className="wa-auto-label">{analyse.data.headline}</div>
              <ul className="biz-findings">
                {analyse.data.psychology.map((p) => <li key={p.pattern}><strong>{p.pattern}.</strong> {p.why}</li>)}
              </ul>
              <div className="wa-auto-label">Things to try</div>
              <ul className="biz-findings">
                {analyse.data.actions.map((a) => <li key={a.action}><strong>{a.action}</strong> ({a.where}): {a.expected}</li>)}
              </ul>
            </div>
          )}
        </div>
      </section>

      <section className="card biz-card">
        <div className="card-header"><h2>Groups of customers</h2></div>
        <div className="card-body">
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Group</th><th className="right">Customers</th><th className="right hide-sm">Bought so far</th><th>What to do</th></tr></thead>
              <tbody>
                {b.segments.map((s) => (
                  <tr key={s.key}><td className="cell-primary">{s.label}</td><td className="right num">{s.customers}</td><td className="right num hide-sm">{fmtCurrency(s.revenue)}</td><td className="subtle">{s.hint}</td></tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="subtle">
            To find new people like your best buyers, send these customers to Meta and Google as lookalike audiences on <Link to="/marketing">Ads</Link>.
            Reorders: {b.reorder_within.d30}% of customers order again within 30 days, {b.reorder_within.d60}% within 60, {b.reorder_within.d90}% within 90.
          </p>
        </div>
      </section>

      <section className="card biz-card">
        <div className="card-header"><h2>When, what and where</h2></div>
        <div className="card-body">
          <div className="biz-days">
            {b.weekdays.map((d) => (
              <div key={d.day} title={`${d.orders} orders`}>
                <span className="biz-bar" style={{ height: `${Math.round((d.orders / maxDay) * 60) + 2}px` }} />
                <span className="subtle">{d.day.slice(0, 3)}</span>
              </div>
            ))}
          </div>
          <p className="subtle">Busiest hours (India time): {peakHours.join(', ') || '–'}.</p>
          {b.pairs.length > 0 && <p><strong>Bought together:</strong> {b.pairs.map((p) => `${p.a} + ${p.b} (${p.orders})`).join(' · ')}</p>}
          {b.entry.length > 0 && <p><strong>First pack → came back:</strong> {b.entry.map((e) => `${e.product} ${e.repeat_rate}% of ${e.customers}`).join(' · ')}</p>}
          {b.places.length > 0 && <p><strong>Where:</strong> {b.places.map((p) => `${p.place} ${p.customers} (${p.repeat_rate}% repeat)`).join(' · ')}</p>}
          {b.free_ship && <p><strong>Free delivery from {fmtCurrency(b.free_ship.threshold)}:</strong> {b.free_ship.just_above} orders just above it, {b.free_ship.just_below} just below.</p>}
        </div>
      </section>
    </>
  );
}

// ---------- setup ----------

function SetupTab() {
  const status = useOutreachStatus().data;
  const save = useOutreachSettings();
  const connect = useGmailConnect();
  const disconnect = useGmailDisconnect();
  const placesCheck = usePlacesCheck();
  const toast = useToast();
  const [params] = useSearchParams();
  const [draft, setDraft] = useState<OutreachSettings | null>(null);
  useEffect(() => {
    if (status && !draft) setDraft(status.settings);
  }, [status, draft]);
  const note = params.get('gmail');
  if (!status || !draft) return <div className="loading">Loading…</div>;
  const g = status.gmail;
  return (
    <>
      {note && <div className="card biz-card biz-note">{note.startsWith('connected:') ? `Gmail connected: ${note.slice(10)}` : note}</div>}
      <section className="card biz-card">
        <div className="card-header"><h2>Gmail and Google Calendar</h2></div>
        <div className="card-body">
          {g.connected ? (
            <div className="biz-inline">
              <Mail size={16} aria-hidden /> Sending from <strong>{g.email}</strong>
              <button className="btn btn-sm" onClick={() => disconnect.mutate()}>Disconnect</button>
            </div>
          ) : (
            <button className="btn btn-primary btn-sm" disabled={!g.configured || connect.isPending} onClick={() => connect.mutate(undefined, { onSuccess: (r) => (window.location.href = r.url), onError: (e) => toast(e.message) })}>
              <Mail size={14} aria-hidden /> Connect Gmail
            </button>
          )}
          {g.error && <p className="biz-loss">{g.error}</p>}
          {!g.configured && (
            <ol className="biz-findings">
              <li>In Google Cloud (the same project as Google Ads is fine): APIs &amp; Services → Library → turn on <strong>Gmail API</strong> and <strong>Google Calendar API</strong>.</li>
              <li>OAuth consent screen: add your Gmail as a test user, then press <strong>Publish app</strong> (otherwise Google signs the app out every 7 days). Google will show an “unverified app” warning when you connect: choose Advanced → Continue.</li>
              <li>Credentials → Create OAuth client ID → <strong>Web application</strong>, with this authorised redirect URI: <code>{g.redirect_uri ?? 'set PUBLIC_URL on the server first'}</code></li>
              <li>In hPanel → the app's Environment variables, add <code>GOOGLE_OAUTH_CLIENT_ID</code> and <code>GOOGLE_OAUTH_CLIENT_SECRET</code>, then redeploy. Missing now: {g.missing.join(', ')}.</li>
            </ol>
          )}
        </div>
      </section>

      <section className="card biz-card">
        <div className="card-header"><h2>Google Places (finding businesses)</h2></div>
        <div className="card-body">
          <p className="subtle">
            {status.places ? 'Connected.' : 'Not set up: searches use the free map only.'} To add it: in the same Google Cloud project turn on <strong>Places API (New)</strong>, create an API
            key restricted to that API, and add it as <code>GOOGLE_PLACES_API_KEY</code> in hPanel. Google gives a free monthly allowance, then charges per search; each search here reads up to 60 places.
          </p>
          {status.places && status.places_checked_at && !status.places_error && <p>Working (checked {fmtRelative(status.places_checked_at)}).</p>}
          {status.places_error && <p className="biz-loss">{status.places_error}</p>}
          {status.places && (
            <button
              className="btn btn-sm"
              disabled={placesCheck.isPending}
              onClick={() => placesCheck.mutate(undefined, { onSuccess: (r) => toast(r.ok ? 'Google Places key works' : (r.error ?? 'Failed')), onError: (e) => toast(e.message) })}
            >
              {placesCheck.isPending ? 'Testing…' : 'Test Google key'}
            </button>
          )}
        </div>
      </section>

      <section className="card biz-card">
        <div className="card-header"><h2>Emails and reply drafts</h2></div>
        <div className="card-body">
          <div className="biz-prices">
            <label className="subtle"><span>Sender name</span><input className="input" value={draft.sender_name} onChange={(e) => setDraft({ ...draft, sender_name: e.target.value })} /></label>
            <label className="subtle"><span>Emails a day</span><input className="input input-num" type="number" min={1} max={200} value={draft.daily_limit} onChange={(e) => setDraft({ ...draft, daily_limit: Number(e.target.value) })} /></label>
            <label className="subtle"><span>Send from (hour)</span><input className="input input-num" type="number" min={0} max={23} value={draft.start_hour} onChange={(e) => setDraft({ ...draft, start_hour: Number(e.target.value) })} /></label>
            <label className="subtle"><span>Until (hour)</span><input className="input input-num" type="number" min={1} max={24} value={draft.end_hour} onChange={(e) => setDraft({ ...draft, end_hour: Number(e.target.value) })} /></label>
            <label className="subtle"><span>Meeting length (min)</span><input className="input input-num" type="number" min={15} max={120} value={draft.meeting_minutes} onChange={(e) => setDraft({ ...draft, meeting_minutes: Number(e.target.value) })} /></label>
          </div>
          <label className="wa-setting wa-notes subtle">
            Signature (it replaces {'{sender}'} in the emails)
            <textarea className="input" rows={3} value={draft.signature} onChange={(e) => setDraft({ ...draft, signature: e.target.value })} />
          </label>
          <label className="wa-setting wa-notes subtle">
            Facts the reply drafts may use: trade prices or margin, minimum order, delivery to shops, samples, payment terms. Claude never makes these up; anything missing is left in [square brackets] for you.
            <textarea className="input" rows={6} value={draft.facts} onChange={(e) => setDraft({ ...draft, facts: e.target.value })} />
          </label>
          <div className="biz-inline">
            <button className="btn btn-primary btn-sm" disabled={save.isPending} onClick={() => save.mutate(draft, { onSuccess: () => toast('Saved'), onError: (e) => toast(e.message) })}>Save</button>
            {!status.claude && <span className="subtle">Reply drafts need ANTHROPIC_API_KEY on the server; without it, replies are still sorted into Stop / Out of office.</span>}
          </div>
        </div>
      </section>
    </>
  );
}
