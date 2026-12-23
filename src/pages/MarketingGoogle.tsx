// Ads page, Google tab: the setup check, what to do next, what people searched (block or add),
// keywords and their quality, searches lost to budget or rank, and who clicks and buys.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, FlaskConical, Search, Target, TriangleAlert } from 'lucide-react';
import {
  GOOGLE_SPLIT_LABELS,
  SEARCH_TERM_ACTION_LABELS,
  type GoogleInsights,
  type GoogleSearchTerm,
  type GoogleSegment,
  type GoogleSplit,
} from '../../shared/google-insights.ts';
import { useGoogleInsights } from '../api.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtRelative } from '../format.ts';
import { useToast } from '../components/Toast.tsx';

const money = (n: number | null) => (n == null ? '–' : fmtCurrency(Math.round(n)));
const conv = (n: number) => fmtNumber(Math.round(n * 10) / 10);
const pct = (n: number | null) => (n == null ? '–' : `${Math.round(n * 100)}%`);
const ACTION_BADGE: Record<GoogleSearchTerm['action'], string> = { add: 'winner', keep: 'keep', block: 'drop', watch: 'testing', blocked: 'untracked' };

export function GoogleDetails({ syncedAt }: { syncedAt: string | null }) {
  const q = useGoogleInsights(syncedAt);
  const i = q.data;
  if (q.isError) return <div className="card"><div className="card-body"><p className="warn">Google details couldn't be loaded: {q.error.message}</p></div></div>;
  if (!i) return null;
  return (
    <>
      <Setup i={i} />
      <SearchTerms i={i} />
      <Keywords i={i} />
      <Reach i={i} />
      <Splits i={i} />
    </>
  );
}

function Setup({ i }: { i: GoogleInsights }) {
  return (
    <div className="card">
      <div className="card-header">
        <h2><Target aria-hidden style={{ width: 18, height: 18 }} /> Google setup and to-dos</h2>
        {i.synced_at && <span className="subtle hide-sm">Details read {fmtRelative(i.synced_at)}{i.from && ` · ${fmtDate(i.from)} – ${fmtDate(i.to!)}`}</span>}
      </div>
      <div className="card-body">
        {!i.synced_at && <p className="subtle">Press Sync now to read search terms, keywords and who clicks from Google.</p>}
        <ul className="check-list">
          {i.checks.map((c) => (
            <li key={c.label}>
              {c.ok ? <CheckCircle2 aria-hidden className="good" /> : <TriangleAlert aria-hidden className="warn" />}
              <span>
                <strong>{c.label}</strong>
                {c.fix && <span className="cell-secondary">{c.fix}</span>}
              </span>
            </li>
          ))}
        </ul>
        {i.tips.length > 0 && (
          <>
            <h3>What to do next</h3>
            <ol>{i.tips.map((t) => <li key={t}>{t}</li>)}</ol>
          </>
        )}
        {i.partial_errors.length > 0 && <p className="subtle">Google didn't give some details: {i.partial_errors.join(' · ')}</p>}
      </div>
    </div>
  );
}

function SearchTerms({ i }: { i: GoogleInsights }) {
  const toast = useToast();
  const [all, setAll] = useState(false);
  if (!i.search_terms.length) return null;
  const rows = all ? i.search_terms : i.search_terms.slice(0, 15);
  const list = i.negatives.join('\n');
  return (
    <div className="card">
      <div className="card-header">
        <h2><Search aria-hidden style={{ width: 18, height: 18 }} /> What people searched</h2>
        <Link className="btn btn-sm" to="/marketing/google-tests?new=1"><FlaskConical aria-hidden /> Test new ads on these searches</Link>
      </div>
      {i.negatives.length > 0 && (
        <div className="card-body">
          <p>
            <strong className="num">{fmtNumber(i.negatives.length)}</strong> {i.negatives.length === 1 ? 'search' : 'searches'} cost <strong className="num">{money(i.wasted)}</strong> with nothing bought. Block them: in Google Ads open{' '}
            <strong>Keywords → Negative keywords → +</strong>, and paste this list.
          </p>
          <button className="btn" onClick={() => navigator.clipboard.writeText(list).then(() => toast('Negative keywords copied'))}>Copy the list to block</button>
        </div>
      )}
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Search</th>
              <th>Do</th>
              <th className="right">Spend</th>
              <th className="right">Clicks</th>
              <th className="right">Conversions</th>
              <th className="right hide-sm">Cost each</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((t) => (
              <tr key={t.term}>
                <td>
                  <span className="cell-primary">{t.term}</span>
                  <span className="cell-secondary">{t.reason}</span>
                </td>
                <td><span className={`badge verdict-${ACTION_BADGE[t.action]}`}>{SEARCH_TERM_ACTION_LABELS[t.action]}</span></td>
                <td className="right num">{money(t.spend)}</td>
                <td className="right num">{fmtNumber(t.clicks)}</td>
                <td className="right num">{conv(t.conversions)}</td>
                <td className="right num hide-sm">{t.conversions ? money(t.spend / t.conversions) : '–'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {i.search_terms.length > 15 && <div className="card-foot"><button className="link-btn" onClick={() => setAll(!all)}>{all ? 'Show fewer' : `Show all ${i.search_terms.length}`}</button></div>}
    </div>
  );
}

function Keywords({ i }: { i: GoogleInsights }) {
  if (!i.keywords.length && !i.ad_groups.length) return null;
  return (
    <div className="card">
      <div className="card-header">
        <h2>Keywords</h2>
        <span className="subtle hide-sm">Quality is Google's 1–10 score: low quality means paying more per click</span>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Keyword</th>
              <th className="right">Quality</th>
              <th className="right">Spend</th>
              <th className="right">Clicks</th>
              <th className="right">Conversions</th>
              <th className="right hide-sm">Cost per click</th>
            </tr>
          </thead>
          <tbody>
            {i.keywords.slice(0, 30).map((k) => (
              <tr key={k.id}>
                <td>
                  <span className="cell-primary">{k.text}</span>
                  <span className="cell-secondary">
                    {k.match.replace(/_/g, ' ')} match{k.ad_group && ` · ${k.ad_group}`}
                    {k.status && k.status !== 'ENABLED' && ` · ${k.status.toLowerCase()}`}
                  </span>
                  {k.note && <span className="cell-secondary verdict-reason">{k.note}</span>}
                </td>
                <td className={`right num${k.quality != null && k.quality <= 4 ? ' warn' : ''}`}>{k.quality ?? '–'}</td>
                <td className="right num">{money(k.spend)}</td>
                <td className="right num">{fmtNumber(k.clicks)}</td>
                <td className="right num">{conv(k.conversions)}</td>
                <td className="right num hide-sm">{k.clicks ? fmtCurrency(Math.round((k.spend / k.clicks) * 10) / 10) : '–'}</td>
              </tr>
            ))}
            {i.keywords.length === 0 &&
              i.ad_groups.map((g) => (
                <tr key={g.id}>
                  <td><span className="cell-primary">{g.name}</span><span className="cell-secondary">Ad group{g.campaign && ` · ${g.campaign}`}</span></td>
                  <td className="right">–</td>
                  <td className="right num">{money(g.spend)}</td>
                  <td className="right num">{fmtNumber(g.clicks)}</td>
                  <td className="right num">{conv(g.conversions)}</td>
                  <td className="right num hide-sm">{g.clicks ? fmtCurrency(Math.round((g.spend / g.clicks) * 10) / 10) : '–'}</td>
                </tr>
              ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Reach({ i }: { i: GoogleInsights }) {
  const rows = i.campaigns.filter((c) => c.shown != null || c.spend > 0);
  if (!rows.length) return null;
  return (
    <div className="card">
      <div className="card-header">
        <h2>Searches your ads missed</h2>
        <span className="subtle hide-sm">Last 30 days: of the searches each campaign could show on</span>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Campaign</th>
              <th className="right">Shown on</th>
              <th className="right">Missed: budget ran out</th>
              <th className="right">Missed: ad rank too low</th>
              <th className="right hide-sm">Spend</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id}>
                <td>
                  <span className="cell-primary">{c.name}</span>
                  <span className="cell-secondary">{[c.channel, c.bidding].filter(Boolean).map((x) => x!.toLowerCase().replace(/_/g, ' ')).join(' · ')}</span>
                  {c.advice && <span className="cell-secondary verdict-reason">{c.advice}</span>}
                </td>
                <td className="right num">{pct(c.shown)}</td>
                <td className={`right num${(c.lost_budget ?? 0) >= 0.2 ? ' warn' : ''}`}>{pct(c.lost_budget)}</td>
                <td className={`right num${(c.lost_rank ?? 0) >= 0.3 ? ' warn' : ''}`}>{pct(c.lost_rank)}</td>
                <td className="right num hide-sm">{money(c.spend)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const VERDICT = { strong: ['winner', 'Stronger'], average: ['untracked', 'Average'], weak: ['drop', 'Weaker'], thin: ['untracked', 'Too little data'] } as const;

function Splits({ i }: { i: GoogleInsights }) {
  const kinds = (Object.keys(GOOGLE_SPLIT_LABELS) as GoogleSplit[]).filter((k) => i.splits[k].some((s) => s.spend > 0 || s.clicks > 0));
  const [pick, setPick] = useState<GoogleSplit | null>(null);
  if (!kinds.length) return null;
  const view = pick && kinds.includes(pick) ? pick : kinds[0];
  const rows: GoogleSegment[] = i.splits[view].filter((s) => s.spend > 0 || s.clicks > 0);
  const word = i.goal === 'conversions' ? 'Conversions' : 'Clicks';
  const max = Math.max(1, ...rows.map((r) => r[i.goal]));
  return (
    <div className="card">
      <div className="card-header">
        <h2>Who clicks and buys on Google</h2>
        <div className="seg" role="group" aria-label="Split by">
          {kinds.map((k) => <button key={k} aria-pressed={view === k} onClick={() => setPick(k)}>{GOOGLE_SPLIT_LABELS[k]}</button>)}
        </div>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>{GOOGLE_SPLIT_LABELS[view]}</th>
              <th className="right">Spent</th>
              {i.goal === 'conversions' && <th className="right">Clicks</th>}
              <th>{word}</th>
              <th className="right">Cost each</th>
              <th>For the money</th>
              {view === 'region' && <th className="right hide-sm">Store orders (all time)</th>}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const n = r[i.goal];
              const [cls, label] = VERDICT[r.verdict];
              return (
                <tr key={r.key}>
                  <td>{r.label}</td>
                  <td className="right num">{money(r.spend)}</td>
                  {i.goal === 'conversions' && <td className="right num">{fmtNumber(r.clicks)}</td>}
                  <td className="num"><div className="who-bar"><span>{conv(n)}</span><div className="bar-track"><span className="bar-inline" style={{ display: 'block', width: `${(n / max) * 100}%` }} /></div></div></td>
                  <td className="right num">{n ? fmtCurrency(Math.round((r.spend / n) * 10) / 10) : '–'}</td>
                  <td><span className={`badge verdict-${cls}`}>{label}</span></td>
                  {view === 'region' && <td className="right num hide-sm">{fmtNumber(r.store_orders ?? 0)}</td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="card-foot subtle">
        Last 90 days, counted by Google.{' '}
        {i.goal === 'clicks'
          ? 'Google has recorded too few conversions to compare groups on buying, so this compares clicks: it shows who is curious, not who buys.'
          : '"Stronger" means at least 20% more conversions for the same money than your average.'}
      </div>
    </div>
  );
}
