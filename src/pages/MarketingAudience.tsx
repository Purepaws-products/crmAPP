// Ads page: who buys. Ages, gender and placements from Meta's whole history, states and cities from
// the store's own orders, and a suggested audience that a new creative test can use in one press.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Target } from 'lucide-react';
import { AD_GENDER_LABELS, AUDIENCE_GOAL_LABELS, SEGMENT_VERDICT_LABELS, type AudienceProfile, type AudienceSegment, type AudienceSuggestion } from '../../shared/audience.ts';
import { useWhoBuys } from '../api.ts';
import { fmtCurrency, fmtPrice, fmtDate, fmtMonth, fmtNumber } from '../format.ts';

const money = (n: number | null) => (n == null ? '–' : fmtCurrency(Math.round(n)));
const CONFIDENCE = {
  strong: 'Based on purchases.',
  some: 'Based on add-to-carts: there are too few purchases to compare groups on yet.',
  thin: 'States come from your store orders. Ages and gender are left open until Meta records enough purchases or add-to-carts.',
} as const;
const VIEWS = { ages: 'Age', genders: 'Gender', groups: 'Age and gender', placements: 'Placement' } as const;

export const suggestionText = (s: AudienceSuggestion) =>
  `${AD_GENDER_LABELS[s.gender]}, ${s.age_min} to ${s.age_max === 65 ? '65+' : s.age_max}, in ${s.states.length ? s.states.join(', ') : 'all of India'}`;

export function WhoBuys() {
  const q = useWhoBuys();
  const p = q.data;
  if (q.isError) return <div className="card"><div className="card-body"><p className="warn">Who buys couldn't be loaded: {q.error.message}</p></div></div>;
  if (!p) return null;
  const s = p.suggestion;
  return (
    <div className="card">
      <div className="card-header">
        <h2><Target aria-hidden style={{ width: 18, height: 18 }} /> Who buys</h2>
        {p.from && <span className="subtle">All ads, {fmtMonth(p.from, true)} to {fmtMonth(p.to!, true)}</span>}
      </div>
      <div className="card-body who-buys">
        {p.error && <p className="warn">Meta's audience figures couldn't be updated: {p.error}</p>}
        {s ? (
          <div className="who-best">
            <span className="subtle">Best audience so far</span>
            <strong>{suggestionText(s)}</strong>
            <ul>{s.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
            <span className="subtle">{CONFIDENCE[s.confidence]}</span>
            <div><Link className="btn" to="/marketing/tests?who=1">Test ads on this audience</Link></div>
          </div>
        ) : (
          <p className="subtle">Not enough ads or store orders yet to tell who buys.</p>
        )}
        {p.goal === 'clicks' && (
          <p className="warn">
            Meta recorded only {fmtNumber(p.meta_totals.purchases)} purchases and {fmtNumber(p.meta_totals.add_to_cart)} add-to-carts from {fmtNumber(p.meta_totals.clicks)} clicks, so it can't say yet which ages or gender buy. The figures below only show who clicks.
          </p>
        )}
        {p.goal ? <Segments p={p} /> : !p.error && <p className="subtle">{p.synced_at ? 'Meta has no ad results by age or gender for this account.' : 'Press Sync now to read ages, gender and places from Meta. The first time can take a few minutes.'}</p>}
        <States p={p} />
      </div>
    </div>
  );
}

function Segments({ p }: { p: AudienceProfile }) {
  const [view, setView] = useState<keyof typeof VIEWS>('ages');
  const rows: AudienceSegment[] = view === 'groups' || view === 'placements' ? p[view].slice(0, 12) : p[view];
  const word = AUDIENCE_GOAL_LABELS[p.goal!];
  const max = Math.max(1, ...rows.map((r) => r.results));
  return (
    <section>
      <div className="who-head">
        <h3>Who responds to ads</h3>
        <div className="seg" role="group" aria-label="Split by">
          {(Object.keys(VIEWS) as (keyof typeof VIEWS)[]).map((k) => <button key={k} aria-pressed={view === k} onClick={() => setView(k)}>{VIEWS[k]}</button>)}
        </div>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>{VIEWS[view]}</th><th className="right">Spent</th>{p.goal !== 'clicks' && <th className="right">Clicks</th>}<th>{word[0].toUpperCase() + word.slice(1)}</th><th className="right">Cost each</th><th>For the money</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.key}>
                <td>{r.label}</td>
                <td className="right num">{money(r.spend)}</td>
                {p.goal !== 'clicks' && <td className="right num">{fmtNumber(r.clicks)}</td>}
                <td className="num"><div className="who-bar"><span>{fmtNumber(Math.round(r.results))}</span><div className="bar-track"><span className="bar-inline" style={{ display: 'block', width: `${(r.results / max) * 100}%` }} /></div></div></td>
                <td className="right num">{r.cost_per_result == null ? '–' : r.cost_per_result < 20 ? fmtPrice(r.cost_per_result) : money(r.cost_per_result)}</td>
                <td><span className={`badge verdict-${r.verdict === 'strong' ? 'winner' : r.verdict === 'weak' ? 'drop' : 'untracked'}`}>{SEGMENT_VERDICT_LABELS[r.verdict]}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="subtle">Counted by Meta. "Stronger" means at least 20% more {word} for the same money than your average.</p>
    </section>
  );
}

function States({ p }: { p: AudienceProfile }) {
  const [all, setAll] = useState(false);
  const b = p.buyers;
  if (!b.orders) return null;
  const rows = all ? p.states : p.states.slice(0, 6);
  return (
    <section>
      <div className="who-head">
        <h3>Where buyers are</h3>
        <span className="subtle">{fmtNumber(b.orders)} store orders from {fmtNumber(b.customers)} people since {fmtDate(b.since)} · {fmtNumber(b.repeat_customers)} bought again</span>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead><tr><th>State</th><th className="right">Orders</th><th className="right">People</th><th className="right">Bought again</th><th className="right">Sales</th><th className="right">Meta spend there</th></tr></thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.name}>
                <td>{s.name}</td>
                <td className="right num">{fmtNumber(s.orders)}</td>
                <td className="right num">{fmtNumber(s.customers)}</td>
                <td className="right num">{fmtNumber(s.repeat_customers)}</td>
                <td className="right num">{money(s.revenue)}</td>
                <td className="right num">{money(s.ad_spend)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {p.states.length > 6 && <button className="link-btn" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${p.states.length} states`}</button>}
      {p.cities.length > 0 && <p className="subtle">Top cities: {p.cities.map((c) => `${c.name} (${c.orders})`).join(', ')}.</p>}
    </section>
  );
}
