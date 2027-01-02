import { Fragment, useState, type ReactNode } from 'react';
import { Bar, CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { Link, useSearchParams } from 'react-router-dom';
import { AlertTriangle, ChartNoAxesCombined, ChevronDown, ChevronRight, Copy, FlaskConical, RefreshCw } from 'lucide-react';
import { GOOGLE_URL_SUFFIX, META_URL_TAGS, type AdPlatform, ORDER_CHANNEL_LABELS, type AdMetrics, type AdRow, type MarketingOverview, type MetaAdsStatus } from '../../shared/marketing.ts';
import { useGoogleAdsStatus, useMarketingOverview, useMarketingStatus, useSyncGoogleAds, useSyncMetaAds, useGooglePlan } from '../api.ts';
import { fmtCompactCurrency, fmtCurrency, fmtDate, fmtNumber, fmtRelative } from '../format.ts';
import { ChartCard, Kpi } from '../components/Charts.tsx';
import { useToast } from '../components/Toast.tsx';
import { WhoBuys } from './MarketingAudience.tsx';
import { GoogleDetails } from './MarketingGoogle.tsx';
import { GOOGLE_VIEWS, GoogleSmart, type GoogleView } from './GoogleSmart.tsx';
import { BuyerMapCard } from './BuyerMap.tsx';
import { AdBalances } from '../components/AdBalances.tsx';
import { CustomerLists, GoogleCustomerLists, WeeklyReport } from './MarketingOutreach.tsx';
import { AdAlerts, AdAnalysis, CampaignCode, DiscountCodes, OrderWorth, VerdictBadge } from './MarketingInsights.tsx';

const ACCENT = '#b9121b'; // store sales
const INK = '#3f3f3f'; // ad spend
const AXIS = { fill: '#737373', fontSize: 12 };
const GRID = 'rgb(23 23 23 / 6%)';
const PERIODS = [7, 14, 30, 90, 365] as const;

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const ratio = (a: number, b: number) => (b > 0 ? a / b : null);
const fmtRoas = (n: number | null) => (n == null ? '–' : `${n.toFixed(n >= 10 ? 0 : 1)}×`);
const fmtMoneyOrDash = (n: number | null) => (n == null ? '–' : fmtCurrency(Math.round(n)));
const fmtRate = (n: number | null) => (n == null ? '–' : `${(n * 100).toFixed(n < 0.1 ? 2 : 1)}%`);
const shortDay = (d: string) => new Date(`${d}T00:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });

const STATUS: Record<string, string> = {
  ACTIVE: 'Running',
  PAUSED: 'Paused',
  CAMPAIGN_PAUSED: 'Campaign paused',
  ADSET_PAUSED: 'Ad set paused',
  ARCHIVED: 'Archived',
  DELETED: 'Deleted',
  DISAPPROVED: 'Rejected',
  PENDING_REVIEW: 'In review',
  WITH_ISSUES: 'Has issues',
  IN_PROCESS: 'Updating',
};

/** Where the Meta money and the orders are, state by state. */
function MetaMap() {
  const status = useGoogleAdsStatus();
  // The buyer figures come with the Google plan; they are from the store's orders and Meta's results.
  const b = useGooglePlan(status.data?.last_sync_at ?? null).data?.buyers;
  return b?.orders ? <BuyerMapCard b={b} meta /> : null;
}

export function MarketingPage() {
  const [days, setDays] = useState<(typeof PERIODS)[number]>(30);
  const to = localDay(new Date());
  const from = localDay(new Date(Date.now() - (days - 1) * 86_400_000));
  const [params, setParams] = useSearchParams();
  const platform: AdPlatform = params.get('platform') === 'google' ? 'google' : 'meta';
  const isMeta = platform === 'meta';
  const name = isMeta ? 'Meta' : 'Google';
  // Google opens on what to do; its figures are under Results.
  const asked = params.get('view') as GoogleView | null;
  const view: GoogleView = asked && asked in GOOGLE_VIEWS ? asked : 'start';
  const setView = (v: GoogleView) => {
    setParams(v === 'start' ? { platform: 'google' } : { platform: 'google', view: v });
    window.scrollTo({ top: 0 });
  };
  const showResults = isMeta || view === 'results';
  const metaStatus = useMarketingStatus();
  const googleStatus = useGoogleAdsStatus();
  const overview = useMarketingOverview(from, to, platform);
  const metaSync = useSyncMetaAds();
  const googleSync = useSyncGoogleAds();
  const sync = isMeta ? metaSync : googleSync;
  const toast = useToast();
  const s = (isMeta ? metaStatus : googleStatus).data;

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Ads</h1>
          <p className="muted">
            {s?.account_name ? `${name} ad account: ${s.account_name}` : `${name} ads and the store orders they bring in`}
            {s?.last_sync_at && <> · synced {fmtRelative(s.last_sync_at)}</>}
          </p>
        </div>
        <div className="header-actions">
          <div className="seg" role="group" aria-label="Ad platform">
            {(['meta', 'google'] as const).map((p) => (
              <button key={p} aria-pressed={platform === p} onClick={() => setParams(p === 'meta' ? {} : { platform: p }, { replace: true })}>
                {p === 'meta' ? 'Meta' : 'Google'}
              </button>
            ))}
          </div>
          {showResults && <div className="seg" role="group" aria-label="Period">
            {PERIODS.map((p) => (
              <button key={p} aria-pressed={days === p} onClick={() => setDays(p)}>
                {p === 365 ? '1 year' : `${p} days`}
              </button>
            ))}
          </div>}
          <Link className="btn" to="/marketing/insights">Insights</Link>
          <Link className="btn" to="/marketing/analysis"><ChartNoAxesCombined aria-hidden /> Analysis</Link>
          {s?.connected && (
            <Link className="btn" to={isMeta ? '/marketing/tests' : '/marketing/google-tests'}><FlaskConical aria-hidden /> Creative tests</Link>
          )}
          {s?.connected && (
            <button
              className="btn"
              disabled={sync.isPending || s.running}
              onClick={() => sync.mutate(undefined, { onError: (e) => toast(e.message) })}
            >
              <RefreshCw aria-hidden className={sync.isPending || s.running ? 'spin' : undefined} />
              {sync.isPending || s.running ? 'Syncing…' : 'Sync now'}
            </button>
          )}
        </div>
      </div>

      {!isMeta && (
        <div className="seg gs-tabs" role="group" aria-label="Google ads">
          {(Object.keys(GOOGLE_VIEWS) as GoogleView[]).map((v) => <button key={v} aria-pressed={view === v} onClick={() => setView(v)}>{GOOGLE_VIEWS[v]}</button>)}
        </div>
      )}
      <AdBalances />
      {isMeta && <MetaMap />}
      {s && !s.connected && (isMeta ? <ConnectMeta status={s} /> : <ConnectGoogle status={s} />)}
      {s?.connected && s.last_sync_error && (
        <div className="card alert-card">
          <div className="card-body">
            <p className="warn"><AlertTriangle aria-hidden style={{ width: 16, height: 16, verticalAlign: '-3px' }} /> The last {name} sync failed: {s.last_sync_error}</p>
          </div>
        </div>
      )}
      {s?.connected && !s.last_sync_at && !s.last_sync_error && (
        <div className="card"><div className="card-body"><p className="subtle">{s.running ? `Reading your ad history from ${name}. The first sync reads up to two years and can take a few minutes.` : 'Connected. Press Sync now to read your ads.'}</p></div></div>
      )}

      {!isMeta && view !== 'results' && <GoogleSmart view={view} go={setView} syncedAt={s?.last_sync_at ?? null} />}
      {showResults && overview.isLoading && <div className="loading">Loading…</div>}
      {showResults && overview.isError && <div className="empty">The ads overview couldn't be loaded. Check your connection, then refresh</div>}
      {showResults && overview.data && overview.data.platform === platform && (!isMeta && !s?.last_sync_at ? null : <Overview data={overview.data} days={days} />)}
    </>
  );
}

function ConnectGoogle({ status }: { status: MetaAdsStatus }) {
  return (
    <div className="card">
      <div className="card-header"><h2>Connect your Google Ads account</h2></div>
      <div className="card-body">
        <p>The app reads your Google campaigns and their results, and matches them to store orders. It only reads; nothing in your ad account changes.</p>
        <p className="subtle">Missing on the server: {status.missing.join(', ')}</p>
      </div>
    </div>
  );
}

function ConnectMeta({ status }: { status: MetaAdsStatus }) {
  return (
    <div className="card">
      <div className="card-header"><h2>Connect your Meta ad account</h2></div>
      <div className="card-body">
        <p>The app reads your campaigns, ads and their results from Meta. It only reads for now; nothing in your ad account changes.</p>
        <ol className="steps">
          <li>In <strong>Meta Business Settings → Users → System users</strong>, add a system user (Admin) or pick an existing one.</li>
          <li>Under <strong>Assign assets</strong>, give it your ad account with <strong>Manage ad account</strong> (or at least View performance).</li>
          <li>Press <strong>Generate token</strong>, choose your app, tick <strong>ads_read</strong> (and <strong>ads_management</strong>, needed later for creating ads), and set it to never expire.</li>
          <li>On the server, set <code>META_ADS_TOKEN</code> to the token and <code>META_AD_ACCOUNT_ID</code> to the ad account number (Ads Manager shows it next to the account name), then redeploy.</li>
        </ol>
        <p className="subtle">Missing on the server: {status.missing.join(', ')}</p>
      </div>
    </div>
  );
}

function Overview({ data, days }: { data: MarketingOverview; days: number }) {
  const t = data.totals;
  const roas = ratio(t.store_revenue, t.spend);
  const metaRoas = ratio(t.platform_value, t.spend);
  const cpo = ratio(t.spend, t.store_orders);
  const metaCpp = ratio(t.spend, t.platform_purchases);
  const ctr = ratio(t.link_clicks, t.impressions);
  const chart = data.days.map((d) => ({ ...d, label: shortDay(d.date) }));
  const period = days === 365 ? 'last 12 months' : `last ${days} days`;
  const coverage = ratio(data.attributed_orders, data.website_orders);
  const isMeta = data.platform === 'meta';
  const says = isMeta ? 'Meta says' : 'Google says';
  const maxChannel = Math.max(1, ...data.channels.map((c) => c.revenue));

  return (
    <>
      <AdAlerts data={data} />
      <section className="hero" aria-label="Ads summary">
        <div className="hero-label">Store sales from {isMeta ? 'Meta' : 'Google'} ads, {period}</div>
        <div className="hero-value num">{fmtCurrency(t.store_revenue)}</div>
        <div className="hero-sub">
          <strong className="num">{fmtNumber(t.store_orders)}</strong> {t.store_orders === 1 ? 'order' : 'orders'} on <strong className="num">{fmtCurrency(t.spend)}</strong> ad spend
          {roas != null && (
            <>
              : every ₹1 spent brought back <strong className="num">₹{roas.toFixed(2)}</strong>
              {roas < 1 ? ', less than it cost' : ''}
            </>
          )}
        </div>
      </section>

      <div className="kpis">
        <Kpi label="Ad spend" value={fmtCurrency(t.spend)} sub={`${fmtNumber(t.impressions)} views`} />
        <Kpi label="Return on ad spend" value={fmtRoas(roas)} sub={`${says} ${fmtRoas(metaRoas)}`} />
        <Kpi label="Cost per store order" value={fmtMoneyOrDash(cpo)} sub={`${says} ${fmtMoneyOrDash(metaCpp)} per ${isMeta ? 'purchase' : 'conversion'}`} />
        <Kpi label="Click rate" value={fmtRate(ctr)} sub={`${fmtNumber(t.link_clicks)} ${isMeta ? 'link clicks' : 'clicks'}`} />
      </div>

      <div className="grid-main">
        <ChartCard
          title="Ad spend and sales per day"
          legend={
            <span className="legend">
              <span><i style={{ background: INK }} />Ad spend</span>
              <span><i style={{ background: ACCENT }} />Store sales from ads</span>
            </span>
          }
          table={{
            head: ['Day', 'Ad spend', 'Orders', 'Store sales', isMeta ? 'Meta-reported sales' : 'Google-reported value'],
            rows: [...data.days].reverse().map((d) => [fmtDate(d.date), fmtCurrency(d.spend), fmtNumber(d.store_orders), fmtCurrency(d.store_revenue), fmtCurrency(d.platform_value)]),
          }}
        >
          <ResponsiveContainer width="100%" height="100%">
            <ComposedChart data={chart} margin={{ top: 8, right: 4, bottom: 0, left: 0 }} barCategoryGap="20%">
              <CartesianGrid vertical={false} stroke={GRID} />
              <XAxis dataKey="label" tickLine={false} axisLine={{ stroke: 'rgb(23 23 23 / 14%)' }} tick={AXIS} minTickGap={24} />
              <YAxis tickLine={false} axisLine={false} tick={AXIS} width={56} tickFormatter={(v: number) => fmtCompactCurrency(v)} allowDecimals={false} />
              <Tooltip
                cursor={{ fill: 'rgb(23 23 23 / 4%)' }}
                content={({ active, payload }) => {
                  const d = active && payload?.[0]?.payload as (typeof chart)[number] | undefined;
                  if (!d) return null;
                  return (
                    <div className="chart-tooltip sales-tt">
                      <div className="t-label">{fmtDate(d.date)}</div>
                      <div>Ad spend <span className="num">{fmtCurrency(d.spend)}</span></div>
                      <div>Store sales <span className="num">{fmtCurrency(d.store_revenue)}</span> ({d.store_orders})</div>
                    </div>
                  );
                }}
              />
              <Bar dataKey="spend" fill={INK} radius={[3, 3, 0, 0]} maxBarSize={28} isAnimationActive={false} />
              <Line dataKey="store_revenue" stroke={ACCENT} strokeWidth={2} dot={false} isAnimationActive={false} />
            </ComposedChart>
          </ResponsiveContainer>
        </ChartCard>

        <div className="card">
          <div className="card-header"><h2>Where website sales came from</h2></div>
          <div className="card-body">
            {data.channels.length === 0 ? (
              <p className="subtle">No website sales in this period</p>
            ) : (
              <ul className="share-list">
                {data.channels.map((c) => (
                  <li key={c.channel}>
                    <div className="share-top">
                      <span>{ORDER_CHANNEL_LABELS[c.channel]}</span>
                      <span className="num">{fmtCurrency(c.revenue)}</span>
                    </div>
                    <div className="bar-track"><span className="bar-inline" style={{ display: 'block', width: `${(c.revenue / maxChannel) * 100}%` }} /></div>
                    <div className="subtle num">{fmtNumber(c.orders)} {c.orders === 1 ? 'order' : 'orders'}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          {coverage != null && coverage < 0.8 && (
            <div className="card-foot subtle">
              Only {Math.round(coverage * 100)}% of these orders say where they came from. Turn on <strong>WooCommerce → Settings → Advanced → Features → Order attribution</strong> so every new order does.
            </div>
          )}
        </div>
      </div>

      {isMeta && <WhoBuys />}
      <AdAnalysis data={data} />
      {isMeta ? <TrackingHint data={data} /> : <GoogleTracking data={data} />}
      <Campaigns rows={data.campaigns} data={data} />
      {!isMeta && <GoogleDetails syncedAt={data.meta.last_sync_at} />}
      <OrderWorth e={data.economics} />
      <DiscountCodes data={data} />
      <div className="grid-2">
        <WeeklyReport />
        {isMeta ? <CustomerLists /> : <GoogleCustomerLists />}
      </div>
      <PastBursts data={data} />
    </>
  );
}

/** Store sales while each past campaign ran, against the two weeks before: works even for ads with no tracking. */
function PastBursts({ data }: { data: MarketingOverview }) {
  const ww = data.with_without;
  if (!data.bursts.length || !ww) return null;
  const perDay = (n: number, days: number) => (days ? n / days : 0);
  const adRate = perDay(ww.ad_day_orders, ww.ad_days);
  const quietRate = perDay(ww.quiet_day_orders, ww.quiet_days);
  const fmtRate1 = (n: number) => n.toFixed(n < 10 ? 1 : 0);
  return (
    <div className="card">
      <div className="card-header">
        <h2>Did past ads move sales?</h2>
        <span className="subtle hide-sm">All store orders, from the first ad ({fmtDate(ww.since)}) to today</span>
      </div>
      <div className="card-body">
        <p>
          On days with ads running (and the 3 days after) the store took <strong className="num">{fmtRate1(adRate)}</strong> orders a day,{' '}
          <span className="num">{fmtCurrency(Math.round(perDay(ww.ad_day_revenue, ww.ad_days)))}</span> in sales. On the other{' '}
          {fmtNumber(ww.quiet_days)} days: <strong className="num">{fmtRate1(quietRate)}</strong> a day,{' '}
          <span className="num">{fmtCurrency(Math.round(perDay(ww.quiet_day_revenue, ww.quiet_days)))}</span>.
          {quietRate > 0 && ` That's ${adRate >= quietRate ? `${Math.round((adRate / quietRate - 1) * 100)}% more` : `${Math.round((1 - adRate / quietRate) * 100)}% fewer`} on ad days.`}
        </p>
        <p className="subtle">Seasons, offers and word of mouth move sales too, so treat this as a hint, not proof. Ads with tracking set up are measured exactly above.</p>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Campaign</th>
              <th className="right">Spend</th>
              <th className="right">Orders a day, 2 weeks before</th>
              <th className="right">Orders a day, while running</th>
              <th className="right">Extra orders</th>
              <th className="right hide-sm">Cost per extra order</th>
            </tr>
          </thead>
          <tbody>
            {data.bursts.map((b) => {
              const before = perDay(b.before_orders, b.before_days);
              const during = perDay(b.during_orders, b.during_days);
              const extra = b.during_orders - before * b.during_days;
              return (
                <tr key={b.campaign_id}>
                  <td>
                    <span className="cell-primary">{b.name}</span>
                    <span className="cell-secondary">
                      {fmtDate(b.start)}{b.end !== b.start && ` – ${fmtDate(b.end)}`}
                      {b.overlaps && ' · another ad ran just before, so the comparison is rough'}
                    </span>
                  </td>
                  <td className="right num">{fmtCurrency(b.spend)}</td>
                  <td className="right num">{fmtRate1(before)}</td>
                  <td className={`right num${during > before ? ' good' : ''}`}>{fmtRate1(during)}</td>
                  <td className="right num">{extra > 0 ? `+${extra.toFixed(1)}` : '0'}</td>
                  <td className="right num hide-sm">{extra >= 1 ? fmtCurrency(Math.round(b.spend / extra)) : '–'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

/** Google: until the account's Final URL suffix is set, store orders can't name their campaign. */
function GoogleTracking({ data }: { data: MarketingOverview }) {
  const toast = useToast();
  const untagged = data.campaigns.filter((c) => !c.tracked && c.spend > 0).length;
  if (!untagged && !data.unmatched_meta_orders) return null;
  return (
    <div className="card">
      <div className="card-header"><h2>Trace every order to its campaign</h2></div>
      <div className="card-body">
        <p>
          {data.unmatched_meta_orders > 0
            ? `${fmtNumber(data.unmatched_meta_orders)} ${data.unmatched_meta_orders === 1 ? 'order' : 'orders'} (${fmtCurrency(data.unmatched_meta_revenue)}) came from Google ads but can't be matched to a campaign.`
            : `${untagged} ${untagged === 1 ? 'campaign spends' : 'campaigns spend'} without tracking, so their store orders can't be counted.`}{' '}
          In Google Ads, open <strong>Admin → Account settings → Tracking</strong>, and paste this into <strong>Final URL suffix</strong>:
        </p>
        <div className="test-row" style={{ marginTop: 8 }}>
          <input className="input" readOnly value={GOOGLE_URL_SUFFIX} onFocus={(e) => e.currentTarget.select()} aria-label="Final URL suffix" />
          <button className="btn" onClick={() => navigator.clipboard.writeText(GOOGLE_URL_SUFFIX).then(() => toast('Final URL suffix copied'))}>
            <Copy aria-hidden /> Copy
          </button>
        </div>
        <p className="subtle" style={{ marginTop: 8 }}>It counts from the next click; past orders stay unmatched.</p>
      </div>
    </div>
  );
}

/** Shown when ad orders can't be traced to their ads: the URL tags to add to every Meta ad. */
function TrackingHint({ data }: { data: MarketingOverview }) {
  const toast = useToast();
  const t = data.totals;
  const untraced = data.unmatched_meta_orders > 0 || (t.spend > 0 && t.store_orders === 0 && t.platform_purchases > 0);
  if (!untraced) return null;
  return (
    <div className="card">
      <div className="card-header"><h2>Trace every order to its ad</h2></div>
      <div className="card-body">
        <p>
          {data.unmatched_meta_orders > 0
            ? `${fmtNumber(data.unmatched_meta_orders)} ${data.unmatched_meta_orders === 1 ? 'order' : 'orders'} (${fmtCurrency(data.unmatched_meta_revenue)}) came from Meta ads but can't be matched to a campaign or ad.`
            : 'Meta reports purchases, but no store order has been traced back to an ad yet.'}{' '}
          In Ads Manager, open each ad, and under <strong>Tracking → URL parameters</strong> paste:
        </p>
        <div className="test-row" style={{ marginTop: 8 }}>
          <input className="input" readOnly value={META_URL_TAGS} onFocus={(e) => e.currentTarget.select()} aria-label="URL parameters" />
          <button className="btn" onClick={() => navigator.clipboard.writeText(META_URL_TAGS).then(() => toast('URL parameters copied'))}>
            <Copy aria-hidden /> Copy
          </button>
        </div>
        <p className="subtle" style={{ marginTop: 8 }}>Ads the app creates later will have these set automatically.</p>
      </div>
    </div>
  );
}

function Campaigns({ rows, data }: { rows: AdRow[]; data: MarketingOverview }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const toggle = (id: string) =>
    setOpen((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const render = (r: AdRow, depth: number): ReactNode => {
    const expandable = r.children.length > 0;
    const isOpen = open.has(r.id);
    return (
      <Fragment key={r.id}>
        <tr className={expandable ? 'clickable' : undefined} onClick={expandable ? () => toggle(r.id) : undefined} tabIndex={expandable ? 0 : undefined}
          onKeyDown={expandable ? (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), toggle(r.id)) : undefined}
          aria-expanded={expandable ? isOpen : undefined}>
          <td>
            <div className="ad-name" style={{ paddingLeft: depth * 20 }}>
              {expandable ? (isOpen ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />) : <span className="ad-chev-space" />}
              {r.level === 'ad' && (r.thumbnail_url ? <img className="ad-thumb" src={r.thumbnail_url} alt="" loading="lazy" referrerPolicy="no-referrer" /> : <span className="ad-thumb" />)}
              <span>
                <span className="cell-primary">{r.name}</span>
                <span className="cell-secondary">
                  {r.level === 'campaign' ? 'Campaign' : r.level === 'adset' ? 'Ad set' : 'Ad'}
                  {r.status && ` · ${STATUS[r.status] ?? r.status.toLowerCase().replace(/_/g, ' ')}`}
                  {r.daily_budget != null && ` · ${fmtCurrency(r.daily_budget)}/day`}
                  {r.level === 'campaign' && r.objective && data.platform === 'google' && ` · ${r.objective.toLowerCase().replace(/_/g, ' ')}`}
                  {r.level === 'campaign' && <> · <CampaignCode row={r} data={data} /></>}
                </span>
                {r.verdict && <span className="cell-secondary verdict-reason">{r.verdict.reason}</span>}
              </span>
            </div>
          </td>
          <td><VerdictBadge v={r.verdict} /></td>
          <Cells m={r} />
        </tr>
        {isOpen && r.children.map((c) => render(c, depth + 1))}
      </Fragment>
    );
  };

  return (
    <div className="card">
      <div className="card-header">
        <h2>Campaigns</h2>
        <span className="subtle hide-sm">Judged on store orders against your {fmtCurrency(data.economics.target_cpa)} goal. Open a campaign to see its ads</span>
      </div>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Verdict</th>
              <th className="right">Spend</th>
              <th className="right">Store orders</th>
              <th className="right">Store sales</th>
              <th className="right">Return</th>
              <th className="right hide-sm">Cost per order</th>
              <th className="right hide-sm">{data.platform === 'meta' ? 'Meta purchases' : 'Google conversions'}</th>
              <th className="right hide-sm">Click rate</th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={9} className="subtle">No ads ran in this period</td></tr>}
            {rows.map((r) => render(r, 0))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Cells({ m }: { m: AdMetrics }) {
  const roas = ratio(m.store_revenue, m.spend);
  return (
    <>
      <td className="right num">{fmtCurrency(m.spend)}</td>
      <td className="right num">{fmtNumber(m.store_orders)}</td>
      <td className="right num">{fmtCurrency(m.store_revenue)}</td>
      <td className={`right num${roas != null && roas < 1 && m.spend > 0 ? ' warn' : ''}`}>{fmtRoas(roas)}</td>
      <td className="right num hide-sm">{fmtMoneyOrDash(ratio(m.spend, m.store_orders))}</td>
      <td className="right num hide-sm">{fmtNumber(Math.round(m.platform_purchases))}</td>
      <td className="right num hide-sm">{fmtRate(ratio(m.link_clicks, m.impressions))}</td>
    </>
  );
}
