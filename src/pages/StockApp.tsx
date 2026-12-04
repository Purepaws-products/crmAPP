// The staff stock app at /stock: a phone screen for adding, removing and counting stock.
// It can be added to the home screen, and stands apart from the main CRM layout.
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Bell, ChevronLeft, History, Minus, Package, Plus, Search, X } from 'lucide-react';
import {
  ApiError,
  useAuth,
  useLogin,
  useSetAlertLevel,
  useStockEntries,
  useStockEntry,
  useStockOverview,
  useUndoStockEntry,
} from '../api.ts';
import { fmtQty, fmtRelative } from '../format.ts';
import {
  ADD_REASONS,
  ITEM_STAGES,
  REMOVE_REASONS,
  STOCK_REASON_LABELS,
  type AddReason,
  type InventoryAlert,
  type ItemStage,
  type RemoveReason,
  type StockEntry,
  type StockMode,
  type StockRow,
} from '../../shared/erp.ts';
import '../stock.css';

const NAME_KEY = 'kj-stock-name';
const STAGE_SHORT: Record<ItemStage, string> = {
  finished: 'Jerky',
  packing: 'Dispatch',
  post_production: 'Packing',
  pre_production: 'Ingredients',
};
const MODE_LABEL: Record<StockMode, string> = { add: 'Add', remove: 'Remove', count: 'Count' };

const num = new Intl.NumberFormat('en-IN', { maximumFractionDigits: 3 });

/** How an item's quantity reads: red when it's out and needed, amber when low, grey when nothing's recorded and nobody needs it. */
function qtyTone(i: StockRow) {
  const watched = i.reorder_level != null || i.reserved > 0 || i.daily_use > 0;
  if (i.on_hand <= 0) return watched ? ' out' : ' none';
  return i.low ? ' low' : '';
}

/** The units staff can type in for an item: the base unit, plus the purchase unit when it differs. */
function unitsFor(i: Pick<StockRow, 'unit' | 'purchase_unit' | 'purchase_factor'>) {
  const out = [{ label: i.unit, factor: 1 }];
  if (i.purchase_unit && i.purchase_factor > 1 && i.purchase_unit !== i.unit) out.unshift({ label: i.purchase_unit, factor: i.purchase_factor });
  return out;
}

export function StockApp() {
  const qc = useQueryClient();
  const { data: auth, isLoading, isError } = useAuth();
  const [name, setName] = useState(() => localStorage.getItem(NAME_KEY) ?? '');

  useEffect(() => {
    document.title = 'KJ Stock';
    const onUnauthorized = () => qc.invalidateQueries({ queryKey: ['auth'] });
    window.addEventListener('crm:unauthorized', onUnauthorized);
    return () => window.removeEventListener('crm:unauthorized', onUnauthorized);
  }, [qc]);

  if (isLoading) return <div className="sk-center subtle">Loading…</div>;
  if (isError) return <div className="sk-center">Can't reach the server. Check your connection, then try again.</div>;
  if (auth?.required && !auth.authenticated) return <StockLogin />;
  if (!name)
    return (
      <NamePrompt
        onSave={(n) => {
          localStorage.setItem(NAME_KEY, n);
          setName(n);
        }}
      />
    );
  return (
    <StockHome
      name={name}
      onRename={() => {
        localStorage.removeItem(NAME_KEY);
        setName('');
      }}
    />
  );
}

function StockLogin() {
  const [password, setPassword] = useState('');
  const login = useLogin();
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (password) login.mutate(password);
  };
  const error = login.error instanceof ApiError ? login.error.message : login.error ? "Couldn't reach the server. Try again." : null;
  return (
    <form className="sk-gate" onSubmit={submit}>
      <span className="sk-mark" aria-hidden>KJ</span>
      <h1>Stock</h1>
      <p className="subtle">Kochin Jerky stock room. Sign in with the app password.</p>
      <input type="password" autoComplete="current-password" placeholder="App password" value={password} onChange={(e) => setPassword(e.target.value)} autoFocus />
      {error && <p className="sk-error">{error}</p>}
      <button className="sk-primary" disabled={!password || login.isPending}>{login.isPending ? 'Signing in…' : 'Sign in'}</button>
    </form>
  );
}

function NamePrompt({ onSave }: { onSave: (name: string) => void }) {
  const [v, setV] = useState('');
  return (
    <form
      className="sk-gate"
      onSubmit={(e) => {
        e.preventDefault();
        if (v.trim()) onSave(v.trim().slice(0, 40));
      }}
    >
      <span className="sk-mark" aria-hidden>KJ</span>
      <h1>Who's on this phone?</h1>
      <p className="subtle">Your name goes next to every stock entry you make. This phone remembers it.</p>
      <input placeholder="Your name" value={v} onChange={(e) => setV(e.target.value)} autoFocus autoComplete="given-name" />
      <button className="sk-primary" disabled={!v.trim()}>Continue</button>
    </form>
  );
}

type Tab = 'items' | 'alerts' | 'history';

function StockHome({ name, onRename }: { name: string; onRename: () => void }) {
  const { data, isLoading, isError } = useStockOverview();
  const [tab, setTab] = useState<Tab>('items');
  const [query, setQuery] = useState('');
  const [stage, setStage] = useState<ItemStage | 'all'>('all');
  const [open, setOpen] = useState<number | null>(null);
  const [flash, setFlash] = useState<{ entry: StockEntry; text: string } | null>(null);
  const undo = useUndoStockEntry();
  const flashTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const showFlash = (entry: StockEntry, text: string) => {
    setFlash({ entry, text });
    clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(null), 6000);
  };

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (data?.items ?? [])
      .filter((i) => stage === 'all' || i.stage === stage)
      .filter((i) => !q || i.name.toLowerCase().includes(q) || i.sku.toLowerCase().includes(q));
  }, [data, query, stage]);

  const alertCount = data?.alerts.length ?? 0;
  const current = open != null ? data?.items.find((i) => i.id === open) ?? null : null;

  return (
    <div className="sk">
      <header className="sk-top">
        <div className="sk-title">
          <span className="sk-mark sm" aria-hidden>KJ</span>
          <h1>Stock</h1>
        </div>
        <button className="sk-who" onClick={onRename} title="Change name">{name}</button>
      </header>

      <nav className="sk-tabs" aria-label="Stock views">
        <button className={tab === 'items' ? 'on' : ''} onClick={() => setTab('items')}>
          <Package aria-hidden /> Items
        </button>
        <button className={tab === 'alerts' ? 'on' : ''} onClick={() => setTab('alerts')}>
          <Bell aria-hidden /> Alerts{alertCount > 0 && <span className="sk-count">{alertCount}</span>}
        </button>
        <button className={tab === 'history' ? 'on' : ''} onClick={() => setTab('history')}>
          <History aria-hidden /> History
        </button>
      </nav>

      <main className="sk-body">
        {isLoading && <p className="sk-center subtle">Loading stock…</p>}
        {isError && <p className="sk-center">Couldn't load stock. Pull down or reopen to try again.</p>}
        {data && tab === 'items' && (
          <>
            <div className="sk-search">
              <Search aria-hidden />
              <input type="search" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} enterKeyHint="search" />
              {query && (
                <button aria-label="Clear search" onClick={() => setQuery('')}>
                  <X aria-hidden />
                </button>
              )}
            </div>
            <div className="sk-chips" role="tablist">
              {(['all', ...[...ITEM_STAGES].reverse()] as const).map((s) => (
                <button key={s} role="tab" aria-selected={stage === s} className={stage === s ? 'on' : ''} onClick={() => setStage(s)}>
                  {s === 'all' ? 'All' : STAGE_SHORT[s]}
                </button>
              ))}
            </div>
            <ul className="sk-list">
              {items.map((i) => (
                <li key={i.id}>
                  <button className="sk-row" onClick={() => setOpen(i.id)}>
                    <span className="sk-row-main">
                      <span className="sk-name">{i.name}</span>
                      <span className="sk-meta">
                        {i.sku}
                        {i.reserved > 0 && ` · ${fmtQty(i.reserved, i.unit)} for orders`}
                        {i.days_left != null && i.on_hand > 0 && ` · ~${i.days_left}d left`}
                      </span>
                    </span>
                    <span className={`sk-qty${qtyTone(i)}`}>{fmtQty(i.on_hand, i.unit)}</span>
                  </button>
                </li>
              ))}
              {!items.length && <li className="sk-center subtle">Nothing matches.</li>}
            </ul>
          </>
        )}
        {data && tab === 'alerts' && <AlertsView alerts={data.alerts} onOpen={(id) => setOpen(id)} />}
        {data && tab === 'history' && <HistoryView name={name} onUndone={() => setFlash(null)} />}
      </main>

      {current && (
        <EntrySheet
          key={current.id}
          item={current}
          name={name}
          onClose={() => setOpen(null)}
          onSaved={(entry, text) => {
            setOpen(null);
            showFlash(entry, text);
          }}
        />
      )}

      {flash && (
        <div className="sk-flash" role="status">
          <span>{flash.text}</span>
          {flash.entry.can_undo && (
            <button
              disabled={undo.isPending}
              onClick={() => undo.mutate({ id: flash.entry.id, by: name }, { onSuccess: () => setFlash(null) })}
            >
              Undo
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function entryText(e: StockEntry) {
  if (e.mode === 'count') {
    if (e.change === 0) return `${e.item_name}: count matches, ${fmtQty(e.quantity, e.unit)}`;
    return `${e.item_name}: counted ${fmtQty(e.quantity, e.unit)} (${e.change > 0 ? '+' : ''}${num.format(e.change)})`;
  }
  return `${e.item_name}: ${e.change > 0 ? '+' : '−'}${fmtQty(Math.abs(e.change), e.unit)}`;
}

function EntrySheet({ item, name, onClose, onSaved }: { item: StockRow; name: string; onClose: () => void; onSaved: (e: StockEntry, text: string) => void }) {
  const units = unitsFor(item);
  const [mode, setMode] = useState<StockMode>('add');
  const [unitIdx, setUnitIdx] = useState(0);
  const [amount, setAmount] = useState('');
  const [reason, setReason] = useState<AddReason | RemoveReason>('received');
  const [expiry, setExpiry] = useState('');
  const [note, setNote] = useState('');
  const [levelOpen, setLevelOpen] = useState(false);
  const save = useStockEntry();
  const inputRef = useRef<HTMLInputElement>(null);

  const unit = units[unitIdx] ?? units[0];
  const typed = Number(amount.replace(',', '.'));
  const valid = amount.trim() !== '' && Number.isFinite(typed) && (mode === 'count' ? typed >= 0 : typed > 0);
  const base = valid ? Math.round(typed * unit.factor * 1000) / 1000 : 0;
  const diff = mode === 'count' && valid ? Math.round((base - item.on_hand) * 1000) / 1000 : 0;
  const bigGap = mode === 'count' && valid && item.on_hand > 0 && Math.abs(diff) / item.on_hand > 0.1;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const pickMode = (m: StockMode) => {
    setMode(m);
    setReason(m === 'remove' ? 'used' : 'received');
    save.reset();
    inputRef.current?.focus();
  };
  const step = (d: number) => {
    const next = Math.max(0, (Number.isFinite(typed) ? typed : 0) + d);
    setAmount(num.format(next).replace(/,/g, ''));
  };

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!valid) return;
    save.mutate(
      {
        item_id: item.id,
        mode,
        quantity: base,
        reason: mode === 'count' ? undefined : reason,
        note: note.trim() || undefined,
        expires_at: mode === 'add' && expiry ? expiry : undefined,
        by: name,
      },
      { onSuccess: (entry) => onSaved(entry, entryText(entry) + (entry.flagged ? ' · flagged for review' : '')) },
    );
  };

  const reasons = mode === 'add' ? ADD_REASONS : REMOVE_REASONS;
  const verb = mode === 'add' ? 'Add' : mode === 'remove' ? 'Remove' : 'Save count';
  const label = valid ? `${verb} ${num.format(typed)} ${unit.label}` : verb;
  const err = save.error instanceof ApiError ? save.error.message : save.error ? "Couldn't save. Check your connection and try again." : null;

  return (
    <div className="sk-scrim" onClick={onClose}>
      <form className="sk-sheet" role="dialog" aria-modal="true" aria-label={item.name} onClick={(e) => e.stopPropagation()} onSubmit={submit}>
        <div className="sk-sheet-head">
          <button type="button" className="sk-icon" aria-label="Back" onClick={onClose}>
            <ChevronLeft aria-hidden />
          </button>
          <div>
            <h2>{item.name}</h2>
            <p className="sk-meta">{item.sku}</p>
          </div>
        </div>

        <dl className="sk-figures">
          <div>
            <dt>On shelf</dt>
            <dd className={qtyTone(item).trim()}>{fmtQty(item.on_hand, item.unit)}</dd>
          </div>
          <div>
            <dt>For orders</dt>
            <dd>{fmtQty(item.reserved, item.unit)}</dd>
          </div>
          <div>
            <dt>Free</dt>
            <dd className={item.available < 0 ? 'out' : ''}>{fmtQty(item.available, item.unit)}</dd>
          </div>
        </dl>

        <div className="sk-seg" role="tablist" aria-label="Entry type">
          {(['add', 'remove', 'count'] as const).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} className={mode === m ? `on ${m}` : ''} onClick={() => pickMode(m)}>
              {MODE_LABEL[m]}
            </button>
          ))}
        </div>
        <p className="sk-hint">
          {mode === 'add' && 'Stock that came in.'}
          {mode === 'remove' && 'Stock taken out by hand. Orders shipped in the app are taken off on their own.'}
          {mode === 'count' && 'How many are on the shelf right now. The app is set to this figure.'}
        </p>

        <div className="sk-amount">
          <button type="button" className="sk-step" aria-label="Less" onClick={() => step(-1)}>
            <Minus aria-hidden />
          </button>
          <input
            ref={inputRef}
            inputMode="decimal"
            placeholder="0"
            value={amount}
            onChange={(e) => setAmount(e.target.value.replace(/[^\d.,]/g, ''))}
            aria-label={`Quantity in ${unit.label}`}
            autoFocus
          />
          <button type="button" className="sk-step" aria-label="More" onClick={() => step(1)}>
            <Plus aria-hidden />
          </button>
        </div>
        {units.length > 1 ? (
          <div className="sk-units" role="radiogroup" aria-label="Unit">
            {units.map((u, i) => (
              <button key={u.label} type="button" role="radio" aria-checked={unitIdx === i} className={unitIdx === i ? 'on' : ''} onClick={() => setUnitIdx(i)}>
                {u.label}
                {u.factor > 1 && <span className="sk-meta"> = {fmtQty(u.factor, item.unit)}</span>}
              </button>
            ))}
          </div>
        ) : (
          <p className="sk-unit-one">{unit.label}</p>
        )}
        {unit.factor > 1 && valid && <p className="sk-hint center">= {fmtQty(base, item.unit)}</p>}

        {mode === 'count' && valid && (
          <p className={`sk-diff${bigGap ? ' big' : ''}`}>
            {diff === 0
              ? 'Matches the app'
              : `${diff > 0 ? `${fmtQty(diff, item.unit)} more` : `${fmtQty(-diff, item.unit)} less`} than the app's ${fmtQty(item.on_hand, item.unit)}`}
            {bigGap && ' · will be flagged for the owner to check'}
          </p>
        )}

        {mode !== 'count' && (
          <div className="sk-reasons" role="radiogroup" aria-label="Reason">
            {reasons.map((r) => (
              <button key={r} type="button" role="radio" aria-checked={reason === r} className={reason === r ? 'on' : ''} onClick={() => setReason(r)}>
                {STOCK_REASON_LABELS[r]}
              </button>
            ))}
          </div>
        )}

        {mode === 'add' && (
          <label className="sk-field">
            <span>Best before (optional)</span>
            <input type="date" value={expiry} onChange={(e) => setExpiry(e.target.value)} />
          </label>
        )}
        <label className="sk-field">
          <span>Note (optional)</span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder={mode === 'remove' ? 'e.g. torn pouches' : ''} />
        </label>

        {err && <p className="sk-error">{err}</p>}
        <button className={`sk-primary${mode === 'remove' ? ' dark' : ''}`} disabled={!valid || save.isPending}>
          {save.isPending ? 'Saving…' : label}
        </button>

        <div className="sk-level">
          {levelOpen ? (
            <AlertLevel item={item} onDone={() => setLevelOpen(false)} />
          ) : (
            <button type="button" className="sk-link" onClick={() => setLevelOpen(true)}>
              <Bell aria-hidden />
              {item.reorder_level != null ? `Alert when ${fmtQty(item.reorder_level, item.unit)} or less` : 'Set a low-stock alert'}
            </button>
          )}
        </div>
      </form>
    </div>
  );
}

function AlertLevel({ item, onDone }: { item: StockRow; onDone: () => void }) {
  const units = unitsFor(item);
  const [unitIdx, setUnitIdx] = useState(units.length - 1); // base unit by default
  const unit = units[unitIdx];
  const [v, setV] = useState(item.reorder_level != null ? num.format(item.reorder_level / unit.factor).replace(/,/g, '') : '');
  const set = useSetAlertLevel();
  const n = Number(v.replace(',', '.'));
  const ok = v.trim() === '' || (Number.isFinite(n) && n >= 0);
  const apply = () => {
    if (!ok) return;
    set.mutate({ id: item.id, reorder_level: v.trim() === '' ? null : Math.round(n * unit.factor * 1000) / 1000 }, { onSuccess: onDone });
  };
  return (
    <div className="sk-level-edit">
      <span>Alert when stock is at or below</span>
      <div className="sk-level-row">
        <input inputMode="decimal" value={v} onChange={(e) => setV(e.target.value.replace(/[^\d.,]/g, ''))} placeholder="No alert" aria-label="Alert level" />
        {units.length > 1 ? (
          <select value={unitIdx} onChange={(e) => setUnitIdx(Number(e.target.value))} aria-label="Unit">
            {units.map((u, i) => (
              <option key={u.label} value={i}>{u.label}</option>
            ))}
          </select>
        ) : (
          <span className="sk-meta">{unit.label}</span>
        )}
        <button type="button" className="sk-small" disabled={!ok || set.isPending} onClick={apply}>Save</button>
      </div>
      <span className="sk-meta">Counts stock still free after New orders. Leave empty for no alert.</span>
    </div>
  );
}

const ALERT_WORD: Record<InventoryAlert['kind'], string> = {
  out_of_stock: 'Out',
  short_for_orders: 'Short',
  expired: 'Expired',
  low_stock: 'Low',
  runs_out_soon: 'Running out',
  count_gap: 'Count gap',
  expiring: 'Expiring',
};

function AlertsView({ alerts, onOpen }: { alerts: InventoryAlert[]; onOpen: (id: number) => void }) {
  if (!alerts.length)
    return (
      <div className="sk-empty">
        <Bell aria-hidden />
        <p>No stock alerts.</p>
        <p className="subtle">Set a low-stock alert on any item from its screen.</p>
      </div>
    );
  return (
    <ul className="sk-list">
      {alerts.map((a, i) => (
        <li key={`${a.kind}-${a.item_id}-${a.lot_id ?? a.entry_id ?? i}`}>
          <button className="sk-row" onClick={() => onOpen(a.item_id)}>
            <span className="sk-row-main">
              <span className="sk-name">{a.name}</span>
              <span className="sk-meta">{a.message}</span>
            </span>
            <span className={`sk-tag ${a.kind}`}>
              {(a.kind === 'out_of_stock' || a.kind === 'short_for_orders' || a.kind === 'expired') && <AlertTriangle aria-hidden />}
              {ALERT_WORD[a.kind]}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function HistoryView({ name, onUndone }: { name: string; onUndone: () => void }) {
  const { data, isLoading } = useStockEntries();
  const undo = useUndoStockEntry();
  const [err, setErr] = useState<string | null>(null);
  if (isLoading) return <p className="sk-center subtle">Loading…</p>;
  if (!data?.length)
    return (
      <div className="sk-empty">
        <History aria-hidden />
        <p>No stock entries yet.</p>
      </div>
    );
  return (
    <>
      {err && <p className="sk-error pad">{err}</p>}
      <ul className="sk-list">
        {data.map((e) => (
          <li key={e.id} className={`sk-entry${e.undone_at ? ' undone' : ''}`}>
            <span className="sk-row-main">
              <span className="sk-name">{e.item_name}</span>
              <span className="sk-meta">
                {MODE_LABEL[e.mode]}
                {e.reason && e.mode !== 'count' && ` · ${STOCK_REASON_LABELS[e.reason as AddReason] ?? e.reason}`} · {e.entered_by ?? 'Someone'} · {fmtRelative(e.created_at)}
                {e.undone_at && ` · undone`}
                {e.flagged && !e.reviewed_at && !e.undone_at && ' · flagged'}
              </span>
              {e.note && <span className="sk-meta">{e.note}</span>}
            </span>
            <span className="sk-entry-side">
              <span className={`sk-change${e.change < 0 ? ' neg' : ''}`}>
                {e.mode === 'count' ? `= ${fmtQty(e.quantity, e.unit)}` : `${e.change > 0 ? '+' : '−'}${fmtQty(Math.abs(e.change), e.unit)}`}
              </span>
              {e.can_undo && (
                <button
                  className="sk-small ghost"
                  disabled={undo.isPending}
                  onClick={() => {
                    setErr(null);
                    undo.mutate(
                      { id: e.id, by: name },
                      { onSuccess: onUndone, onError: (x) => setErr(x instanceof ApiError ? x.message : "Couldn't undo. Try again.") },
                    );
                  }}
                >
                  Undo
                </button>
              )}
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}
