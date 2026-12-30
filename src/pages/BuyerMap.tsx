// Buyers on a map of India, drawn like coals in a smokehouse: the more a state buys, the hotter it burns.
// Every order leaves the unit in Kakkanad, so lines run from there to each state that buys. The sentence
// on the left says what the map shows; tapping a state zooms in and swaps the list for its details.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { AREA_TIERS, AREA_TIER_LABELS, type AreaTierOrUnset, type GoogleBuyers, type PlanPincode, type PlanState } from '../../shared/google-plan.ts';
import { INDIA_H, INDIA_STATES, INDIA_W, indiaPoint, mapState, type IndiaShape } from '../../shared/india-map.ts';
import { mapPage, useMapTransition } from './map-transition.ts';
import { useGoogleAdsStatus, useGooglePlan } from '../api.ts';
import { fmtCurrency, fmtNumber } from '../format.ts';

type Mode = 'orders' | 'revenue' | 'aov' | 'pincodes' | 'meta_spend' | 'meta_orders';
const MODES: Record<Mode, string> = { orders: 'Orders', revenue: 'Sales', aov: 'Order size', pincodes: 'Pincodes', meta_spend: 'Meta spend', meta_orders: 'Meta orders' };
const counted = (mode: Mode) => mode === 'orders' || mode === 'meta_orders';
const sum = (rows: PlanState[], k: 'meta_spend' | 'meta_orders') => rows.reduce((t, s) => t + s[k], 0);
/** Embers: barely lit to white-hot, one hue. */
const HEAT = ['#87292e', '#b02d34', '#d63d40', '#f46f66', '#ffb8a8'];
const COLD = '#2a2a2d';
/** The state being looked at: iron again, so the coals on it are the pincodes. */
const LIT = '#3d3d41';
const TIER: Record<AreaTierOrUnset, string> = { high: '#ffb8a8', mid: '#f46f66', low: '#b02d34', unset: 'none' };
const HOME = { name: 'Kakkanad', lat: 10.01, lng: 76.35 };
/** Fewer orders than this say nothing about how much people spend. */
const ENOUGH = 10;
type Box = [number, number, number, number];
/** Names go out to sea where there is one, so they never cover the state they name. */
const SEA: Record<string, 'west' | 'east'> = {
  Gujarat: 'west', Maharashtra: 'west', Goa: 'west', Karnataka: 'west', Kerala: 'west', Lakshadweep: 'west',
  'Tamil Nadu': 'east', Puducherry: 'east', 'Andhra Pradesh': 'east', Odisha: 'east', 'West Bengal': 'east', 'Andaman and Nicobar Islands': 'west',
};
/** A little sea on the left, for the names there. */
const ALL: Box = [-24, -13, INDIA_W + 24, ((INDIA_W + 24) * INDIA_H) / INDIA_W];

const money = (n: number) => fmtCurrency(Math.round(n));
const orders = (n: number) => `${fmtNumber(n)} ${n === 1 ? 'order' : 'orders'}`;
const share = (a: number, b: number) => `${Math.round((a / Math.max(b, 1)) * 100)}%`;
const place = (p: PlanPincode) => p.area ?? p.state ?? p.pincode;
const kmFromHome = (p: PlanPincode) => {
  const rad = Math.PI / 180;
  const a = Math.sin(((p.lat! - HOME.lat) * rad) / 2) ** 2 + Math.cos(HOME.lat * rad) * Math.cos(p.lat! * rad) * Math.sin(((p.lng! - HOME.lng) * rad) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(a));
};

/** The state's box with room around it, in the map's own proportions. Tiny places keep some surroundings. */
function zoomTo(s: IndiaShape): Box {
  const [l, t, r, b] = s.box;
  const w = Math.max((r - l) * 1.25, ((b - t) * 1.25 * INDIA_W) / INDIA_H, 60);
  const h = (w * INDIA_H) / INDIA_W;
  return [(l + r) / 2 - w / 2, (t + b) / 2 - h / 2, w, h];
}

/** Glides the view to a new box (at once for people who asked for less motion). */
function useGlide(target: Box): Box {
  const [box, setBox] = useState(target);
  const at = useRef(target);
  const key = target.join();
  useEffect(() => {
    const from = at.current;
    const to = key.split(',').map(Number) as Box;
    const put = (b: Box) => ((at.current = b), setBox(b));
    if (from.join() === key) return;
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return put(to);
    const start = performance.now();
    let id = requestAnimationFrame(function step(now) {
      const t = Math.min(1, Math.max(0, (now - start) / 480));
      const e = 1 - (1 - t) ** 3;
      put(from.map((v, i) => v + (to[i] - v) * e) as Box);
      if (t < 1) id = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(id);
  }, [key]);
  return box;
}

const middle = (s: IndiaShape): [number, number] => [(s.box[0] + s.box[2]) / 2, (s.box[1] + s.box[3]) / 2];

function BuyerMap({ b, start }: { b: GoogleBuyers; start: Mode }) {
  const [mode, setMode] = useState<Mode>(start);
  const [picked, setPicked] = useState<string | null>(null);
  /** A state or pincode being pointed at, in the list or on the map: both sides light up together. */
  const [hot, setHot] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  /** Where the pointer is over the map, for the box beside it. Null: the box sits by the place itself. */
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  const by = useMemo(() => new Map(b.map.map((s) => [s.name, s])), [b.map]);
  const shapes = useMemo(() => new Map(INDIA_STATES.map((s) => [s.name, s])), []);
  const shape = picked ? shapes.get(picked)! : null;
  const view = useGlide(shape ? zoomTo(shape) : ALL);
  const scale = view[2] / INDIA_W; // keeps lines, dots and words the same size on screen while zoomed

  const pins = mode === 'pincodes';
  const metric = pins ? 'orders' : mode;
  const ranked = b.map.filter((s) => (mode === 'aov' ? s.orders >= ENOUGH : s[metric] > 0)).sort((x, y) => y[metric] - x[metric]);
  const top = ranked[0]?.[metric] ?? 1;
  // Order sizes sit close together, so they run from the smallest to the largest; the rest from zero.
  const low = mode === 'aov' && ranked.length > 1 ? ranked.at(-1)![metric] : 0;
  const heat = (name: string) => {
    const s = ranked.find((x) => x.name === name);
    return s ? HEAT[Math.min(HEAT.length - 1, Math.floor(((s[metric] - low) / Math.max(top - low, 1e-9)) * HEAT.length))] : COLD;
  };
  const show = (s: PlanState) => (counted(mode) ? fmtNumber(s[metric]) : money(s[metric]));

  const placed = b.pincodes.filter((p) => p.lat != null && p.lng != null);
  const most = Math.max(...placed.map((p) => p.orders), 1);
  const dots = pins ? placed : shape ? placed.filter((p) => p.state && mapState(p.state) === shape.name) : [];
  const home = indiaPoint(HOME.lat, HOME.lng);

  const pick = (name: string | null) => {
    const last = picked;
    const next = name === picked ? null : name;
    setPicked(next);
    setHot(null);
    requestAnimationFrame(() => {
      const el = root.current;
      if (!el) return;
      // Focus follows the change: to the way back, then to the row it came from.
      el.querySelector<HTMLElement>(next ? '[data-back]' : `[data-row="${last}"]`)?.focus({ preventScroll: true });
      // On a phone the list sits under the map: bring the map back into view, or the zoom goes unseen.
      if (next && el.getBoundingClientRect().top < 0) el.scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    });
  };
  const keys = (name: string) => (e: KeyboardEvent) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), pick(name));

  const hotState = hot ? by.get(hot) : undefined;
  const hotPin = hot ? dots.find((p) => p.pincode === hot) : undefined;
  const labels = !shape && !pins ? ranked.slice(0, 4).filter((s) => shapes.has(s.name)) : [];

  return (
    <section className="bm" ref={root} aria-label="Where buyers are" onKeyDown={(e) => e.key === 'Escape' && picked && (e.stopPropagation(), pick(null))}>
      <div className="bm-side">
        <div className="bm-tabs" role="group" aria-label="Show on the map">
          {(Object.keys(MODES) as Mode[]).map((m) => <button key={m} aria-pressed={mode === m} onClick={() => setMode(m)}>{MODES[m]}</button>)}
        </div>
        {shape
          ? <StatePanel name={shape.name} b={b} s={by.get(shape.name)} hot={hot} setHot={setHot} onClose={() => pick(null)} />
          : <Overview b={b} mode={mode} ranked={ranked} placed={placed} show={show} hot={hot} setHot={setHot} onPick={pick} />}
      </div>
      <div
        className="bm-map"
        onPointerMove={(e) => {
          if (e.pointerType !== 'mouse') return;
          const box = e.currentTarget.getBoundingClientRect();
          setAt({ x: e.clientX - box.left, y: e.clientY - box.top });
        }}
        onPointerLeave={() => (setHot(null), setAt(null))}
      >
        <svg ref={svg} viewBox={view.join(' ')} role="group" aria-label="Map of India, buyers by state">
          {INDIA_STATES.map((s) => {
            const d = by.get(s.name);
            return (
              <path
                key={s.name}
                d={s.d}
                fill={picked === s.name ? LIT : pins || picked ? COLD : heat(s.name)}
                className={picked && picked !== s.name ? 'dim' : undefined}
                strokeWidth={0.9 * scale}
                tabIndex={-1}
                role="button"
                aria-pressed={picked === s.name}
                aria-label={`${s.name}: ${d?.orders ? orders(d.orders) : 'no orders yet'}`}
                onClick={() => pick(s.name)}
                onKeyDown={keys(s.name)}
                onPointerEnter={(e) => e.pointerType === 'mouse' && setHot(s.name)}
              />
            );
          })}
          {(shape || (hot && shapes.has(hot))) && <path className="bm-edge" d={(shape ?? shapes.get(hot!)!).d} strokeWidth={1.6 * scale} />}
          {!shape && !pins &&
            ranked.map((s) => {
              const to = shapes.get(s.name);
              if (!to || s.name === 'Kerala') return null;
              const [x, y] = middle(to);
              const dx = x - home[0];
              const dy = y - home[1];
              // Bows out to the side, so lines to neighbours don't lie on top of each other.
              const d = `M${home}Q${home[0] + dx / 2 + dy * 0.16} ${home[1] + dy / 2 - dx * 0.16} ${x} ${y}`;
              const w = 1 + 2 * Math.sqrt(s.orders / Math.max(b.map[0].orders, 1));
              const lit = shapes.has(hot ?? '') ? (hot === s.name ? ' on' : ' off') : '';
              return (
                <g key={s.name} className={`bm-route${lit}`}>
                  <path className="under" d={d} strokeWidth={w + 2.5} />
                  <path d={d} strokeWidth={w} />
                  <circle cx={x} cy={y} r={w + 0.8} />
                </g>
              );
            })}
          {!shape && !pins && <circle className="bm-home" cx={home[0]} cy={home[1]} r={4.5} />}
          {/* The one pointed at is drawn last, so a crowded city never hides it. */}
          {[...dots].sort((x, y) => Number(x.pincode === hot) - Number(y.pincode === hot)).map((p) => {
            const [x, y] = indiaPoint(p.lat!, p.lng!);
            const r = (4 + 11 * Math.sqrt(p.orders / most)) * scale;
            const colour = TIER[p.tier];
            return (
              <circle
                key={p.pincode}
                className={`bm-dot${hot === p.pincode ? ' on' : ''}`}
                cx={x}
                cy={y}
                r={r}
                fill={colour === 'none' ? '#141414' : colour}
                stroke={colour === 'none' ? '#a1a1a6' : '#141414'}
                strokeWidth={1.5 * scale}
                aria-label={`${p.pincode}, ${place(p)}: ${orders(p.orders)}`}
                onPointerEnter={() => setHot(p.pincode)}
                onClick={() => setHot(p.pincode)}
              />
            );
          })}
          {labels.map((s) => {
            const at = shapes.get(s.name)!;
            const side = SEA[s.name];
            const [mx, y] = middle(at);
            const x = side === 'west' ? at.box[0] - 5 : side === 'east' ? at.box[2] + 6 : at.box[2] - at.box[0] < 70 ? at.box[0] - 6 : mx;
            return (
              <text key={s.name} className="bm-label" x={x} y={y} textAnchor={side === 'east' ? 'start' : side === 'west' || x < at.box[0] ? 'end' : 'middle'}>
                <tspan>{s.name}</tspan>
                <tspan className="n" x={x} dy="1.05em">{show(s)}</tspan>
              </text>
            );
          })}
        </svg>
        {(hotPin || (hot && shapes.has(hot) && hot !== picked)) && (
          <Tip svg={svg} at={at} point={hotPin ? indiaPoint(hotPin.lat!, hotPin.lng!) : middle(shapes.get(hot!)!)}>
            {hotPin ? (
              <>
                <strong>{place(hotPin)}</strong>
                <dl>
                  {hotPin.area && <><dt>Pincode</dt><dd>{hotPin.pincode}</dd></>}
                  <dt>Orders</dt><dd>{fmtNumber(hotPin.orders)}</dd>
                  <dt>Average order</dt><dd>{money(hotPin.aov)}</dd>
                  <dt>Area</dt><dd>{AREA_TIER_LABELS[hotPin.tier]}</dd>
                </dl>
              </>
            ) : (
              <>
                <strong>{hot}</strong>
                {hotState?.orders ? (
                  <dl>
                    <dt>Orders</dt><dd>{fmtNumber(hotState.orders)} ({share(hotState.orders, b.orders)})</dd>
                    <dt>Sales</dt><dd>{money(hotState.revenue)}</dd>
                    <dt>Average order</dt><dd>{money(hotState.aov)}</dd>
                  </dl>
                ) : <span>No orders yet</span>}
              </>
            )}
          </Tip>
        )}
        <p className="bm-read"><Scale mode={mode} low={low} top={top} zoomed={!!shape} /></p>
      </div>
    </section>
  );
}

/** The map's own screen: the app's white page around the dark map. */
export function BuyerMapPage() {
  const status = useGoogleAdsStatus();
  const q = useGooglePlan(status.data?.last_sync_at ?? null);
  const b = q.data?.buyers;
  const meta = useSearchParams()[0].get('view') === 'meta';
  const backTo = meta ? '/marketing' : '/marketing?platform=google&view=buyers';
  const back = useMapTransition(backTo);
  return (
    <>
      <div className="page-header">
        <div>
          <Link to={backTo} className="back-link" onClick={back}><ArrowLeft aria-hidden /> {meta ? 'Meta ads' : 'Buyers'}</Link>
          <h1>Buyers map</h1>
          <p className="muted">Tap a state to see its sales, best seller and top pincodes.</p>
        </div>
      </div>
      {q.isError ? <div className="empty">The map couldn't be loaded: {q.error.message}</div>
        : !b ? <div className="loading">Loading…</div>
        : b.orders ? <BuyerMap key={meta ? 'meta' : 'all'} b={b} start={meta ? 'meta_spend' : 'orders'} />
        : <div className="empty">No online orders in the last year yet. The map fills itself in from your orders</div>}
    </>
  );
}

mapPage.ready = BuyerMapPage;

/** On the white Buyers screen: a small light map that opens the full one. Here more orders are darker, as in the charts around it. */
const LIGHT = ['#f6d5d6', '#e79a9e', '#d55a60', '#b9121b', '#7d0b12'];
export function BuyerMapCard({ b, meta }: { b: GoogleBuyers; meta?: boolean }) {
  const to = `/marketing/buyers-map${meta ? '?view=meta' : ''}`;
  const open = useMapTransition(to);
  // On the Meta screen: where the ad money went, or orders while Meta has reported none.
  const metric = meta && b.map.some((s) => s.meta_spend > 0) ? 'meta_spend' : 'orders';
  const ranked = b.map.filter((s) => s[metric] > 0).sort((x, y) => y[metric] - x[metric]);
  const top = ranked[0]?.[metric] ?? 1;
  const fill = (name: string) => {
    const n = ranked.find((s) => s.name === name)?.[metric];
    return n ? LIGHT[Math.min(LIGHT.length - 1, Math.floor((n / top) * LIGHT.length))] : '#ececee';
  };
  return (
    <Link to={to} className="card bm-card" onClick={open}>
      {/* Framed like the full map, so the two line up as one grows into the other. */}
      <svg viewBox={ALL.join(' ')} aria-hidden>{INDIA_STATES.map((s) => <path key={s.name} d={s.d} fill={fill(s.name)} stroke="#fff" strokeWidth={1.5} />)}</svg>
      <span>
        <strong>{headline(b, metric, ranked, [])}</strong>
        <span className="muted">
          {metric === 'meta_spend'
            ? `Meta has spent in ${ranked.length} ${ranked.length === 1 ? 'state' : 'states'}. ${fmtNumber(sum(b.map, 'meta_orders'))} orders in the last 12 months came from those ads.`
            : `${ranked.length} ${ranked.length === 1 ? 'state' : 'states'} and ${fmtNumber(b.pincodes.length)} pincodes have ordered in the last 12 months.`}
        </span>
        <span className="btn">Open the map <ArrowRight aria-hidden /></span>
      </span>
    </Link>
  );
}

/** The box with a place's numbers: beside the mouse, or by the place itself for taps, keys and the list. */
function Tip({ svg, at, point, children }: { svg: RefObject<SVGSVGElement | null>; at: { x: number; y: number } | null; point: [number, number]; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = box.current;
    const wrap = el?.parentElement;
    const m = svg.current?.getScreenCTM();
    if (!el || !wrap || !m) return;
    const w = wrap.getBoundingClientRect();
    const p = at ?? { x: point[0] * m.a + m.e - w.left, y: point[1] * m.d + m.f - w.top };
    const gap = 16;
    // To the right and below; to the other side where that would run off the map.
    const x = p.x + gap + el.offsetWidth > w.width - 8 ? p.x - gap - el.offsetWidth : p.x + gap;
    const y = p.y + gap + el.offsetHeight > w.height - 8 ? p.y - gap - el.offsetHeight : p.y + gap;
    el.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
  });
  return <div className="bm-tip" ref={box} role="status">{children}</div>;
}

function Scale({ mode, low, top, zoomed }: { mode: Mode; low: number; top: number; zoomed: boolean }) {
  if (mode === 'pincodes' || zoomed)
    return <span className="bm-key">{([...AREA_TIERS, 'unset'] as AreaTierOrUnset[]).map((t) => <span key={t}><i style={TIER[t] === 'none' ? { boxShadow: 'inset 0 0 0 1.5px #a1a1a6' } : { background: TIER[t] }} />{AREA_TIER_LABELS[t]}</span>)}</span>;
  const f = (n: number) => (counted(mode) ? fmtNumber(n) : money(n));
  return <span className="bm-key"><span>{f(counted(mode) ? 1 : low)}<b>{HEAT.map((c) => <i key={c} style={{ background: c }} />)}</b>{f(top)}</span><span>Lines start at your unit in {HOME.name}</span></span>;
}

/** What the map shows, in one sentence. */
function headline(b: GoogleBuyers, mode: Mode, ranked: PlanState[], placed: PlanPincode[]) {
  const [one, two] = ranked;
  if (mode === 'meta_spend') return one ? `${one.name} gets ${share(one.meta_spend, sum(b.map, 'meta_spend'))} of your Meta money` : "Meta hasn't reported spend by state yet";
  if (mode === 'meta_orders') return one ? `${one.name} places ${share(one.meta_orders, sum(b.map, 'meta_orders'))} of the orders from your Meta ads` : 'No orders have been traced to a Meta ad yet';
  if (mode === 'pincodes') return placed[0] ? `${place(placed[0])} leads with ${orders(placed[0].orders)}` : 'No pincodes to place yet';
  if (!one) return mode === 'aov' ? `No state has ${ENOUGH} orders yet` : 'Your orders have no state on them yet';
  if (mode === 'aov') return `${one.name} spends most, ${money(one.aov)} an order`;
  const [total, verb, word] = mode === 'orders' ? [b.orders, 'place', 'orders'] : [b.revenue, 'bring', 'sales'];
  const part = (n: number) => share(n, total);
  return !two || one[mode] >= total * 0.5 ? `${one.name} ${verb}s ${part(one[mode])} of your ${word}` : `${one.name} and ${two.name} ${verb} ${part(one[mode] + two[mode])} of your ${word}`;
}

interface Hot {
  hot: string | null;
  setHot: (name: string | null) => void;
}

function Overview({ b, mode, ranked, placed, show, hot, setHot, onPick }: { b: GoogleBuyers; mode: Mode; ranked: PlanState[]; placed: PlanPincode[]; show: (s: PlanState) => string; onPick: (name: string) => void } & Hot) {
  const [all, setAll] = useState(false);
  const metric = mode === 'pincodes' ? 'orders' : mode;
  const far = placed.map((p) => ({ p, km: kmFromHome(p) })).sort((x, y) => y.km - x.km)[0];
  const max = ranked[0]?.[metric] ?? 1;
  const unplaced = b.orders - b.map.reduce((s, x) => s + x.orders, 0);
  const lost = b.pincodes.length - placed.length;
  return (
    <>
      <h2 className="bm-say">{headline(b, mode, ranked, placed)}</h2>
      {mode === 'orders' && far && far.km > 100 && <p className="bm-sub">The farthest went about {fmtNumber(Math.round(far.km / 10) * 10)} km, to {place(far.p)}.</p>}
      {mode === 'pincodes' ? <PinRows pins={b.pincodes.slice(0, all ? 20 : 6)} hot={hot} setHot={setHot} /> : <ol className="bm-rows" onPointerLeave={() => setHot(null)}>
        {(all ? ranked : ranked.slice(0, 6)).map((s) => (
          <li key={s.name}>
            <button data-row={s.name} className={hot === s.name ? 'on' : undefined} onClick={() => onPick(s.name)} onFocus={() => setHot(s.name)} onBlur={() => setHot(null)} onPointerEnter={(e) => e.pointerType === 'mouse' && setHot(s.name)}>
              <span>{s.name}</span>
              <span className="n">{show(s)}</span>
              <i style={{ width: `${(s[metric] / max) * 100}%` }} />
            </button>
          </li>
        ))}
      </ol>}
      {(mode === 'pincodes' ? b.pincodes : ranked).length > 6 && (
        <button className="bm-link" onClick={() => setAll(!all)}>{all ? 'Show fewer' : mode === 'pincodes' ? `Show the top ${Math.min(20, b.pincodes.length)}` : `Show all ${ranked.length} states`}</button>
      )}
      <p className="bm-note">
        {mode === 'aov' && `Only states with ${ENOUGH} orders or more. `}
        {mode === 'pincodes' && lost > 0 && `${fmtNumber(lost)} ${lost === 1 ? "pincode couldn't" : "pincodes couldn't"} be placed. `}
        {mode === 'pincodes' && 'Dots can be some km out. '}
        {mode !== 'pincodes' && !mode.startsWith('meta') && unplaced > 0 && `${orders(unplaced)} had no state. `}
        {mode === 'meta_spend' ? "Meta's spend by state, over all the history it reports." : mode === 'meta_orders' ? 'Paid online orders the store traced to a Meta ad, last 12 months.' : 'Paid online orders, last 12 months.'} Borders: <a href="https://github.com/datameet/maps" target="_blank" rel="noreferrer">DataMeet</a>, CC BY 4.0, simplified.
      </p>
    </>
  );
}

/** Pincodes with the same colour as their dot. Pointing at one lights its dot, and the other way round. */
function PinRows({ pins, hot, setHot }: { pins: PlanPincode[] } & Hot) {
  return (
    <ol className="bm-rows pins" aria-label="Top pincodes" onPointerLeave={() => setHot(null)}>
      {pins.map((p) => (
        <li key={p.pincode}>
          <button className={hot === p.pincode ? 'on' : undefined} onClick={() => setHot(p.pincode)} onFocus={() => setHot(p.pincode)} onBlur={() => setHot(null)} onPointerEnter={(e) => e.pointerType === 'mouse' && setHot(p.pincode)}>
            <span>{p.area ?? p.pincode} {p.area && <small>{p.pincode}</small>}</span>
            <span className="n">{fmtNumber(p.orders)}</span>
            <i style={{ width: `${(p.orders / pins[0].orders) * 100}%`, background: TIER[p.tier] === 'none' ? '#a1a1a6' : TIER[p.tier] }} />
          </button>
        </li>
      ))}
    </ol>
  );
}

function StatePanel({ name, b, s, hot, setHot, onClose }: { name: string; b: GoogleBuyers; s: PlanState | undefined; onClose: () => void } & Hot) {
  const pins = b.pincodes.filter((p) => p.state && mapState(p.state) === name).slice(0, 5);
  const metaTotal = b.map.reduce((t, x) => t + x.meta_spend, 0);
  return (
    <>
      <button data-back className="bm-link back" onClick={onClose}><ArrowLeft aria-hidden /> All India</button>
      <h2 className="bm-say">{name}{s?.orders ? ` places ${share(s.orders, b.orders)} of your orders` : " hasn't ordered in the last year"}</h2>
      {s?.orders ? (
        <dl className="bm-facts">
          <div><dt>Orders</dt><dd>{fmtNumber(s.orders)}</dd></div>
          <div><dt>Sales</dt><dd>{money(s.revenue)}</dd></div>
          <div><dt>Average order</dt><dd>{money(s.aov)}</dd></div>
          <div><dt>Bought again</dt><dd>{fmtNumber(s.repeat_customers)} <small>of {fmtNumber(s.customers)} people</small></dd></div>
        </dl>
      ) : null}
      {s?.top_product && <p className="bm-sub">Best seller here: {s.top_product}.</p>}
      {!!s?.meta_spend && <p className="bm-sub">{share(s.meta_spend, metaTotal)} of your Meta money went here, {money(s.meta_spend)} so far.</p>}
      {!!s?.meta_orders && <p className="bm-sub">{orders(s.meta_orders)} here came from a Meta ad.</p>}
      {pins.length > 0 && <PinRows pins={pins} hot={hot} setHot={setHot} />}
    </>
  );
}
