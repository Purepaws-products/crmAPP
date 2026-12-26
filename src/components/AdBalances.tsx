import { useState, type FormEvent } from 'react';
import { ExternalLink, RefreshCw, Wallet } from 'lucide-react';
import { useAdBalances, useRefreshAdBalances, useSetGoogleBalance } from '../api.ts';
import { balanceLevel, type AdBalance } from '../../shared/ad-balance.ts';
import { fmtCurrency, fmtRelative } from '../format.ts';
import { useToast } from './Toast.tsx';

const money = (n: number) => fmtCurrency(Math.round(n));
const NAMES = { meta: 'Meta', google: 'Google' } as const;
const LEVEL_WORDS = { empty: 'Out of money', low: 'Add funds now', soon: 'Getting low', ok: 'Fine', unknown: 'Not known' } as const;

/** True when either account needs money soon: for the dot on the Ads menu item. */
export function useFundsLow() {
  const b = useAdBalances().data ?? [];
  return b.some((x) => x.connected && ['empty', 'low'].includes(balanceLevel(x)));
}

/** The money left in each ad account, how long it lasts, and where to add more. */
export function AdBalances() {
  const q = useAdBalances();
  const refresh = useRefreshAdBalances();
  const toast = useToast();
  if (!q.data) return null;
  const shown = q.data.filter((b) => b.connected || b.source !== 'none');
  if (!shown.length) return null;
  return (
    <div className="card funds">
      <div className="card-header">
        <h2><Wallet aria-hidden /> Money in the ad accounts</h2>
        <button className="btn btn-sm" disabled={refresh.isPending} onClick={() => refresh.mutate(undefined, { onError: (e) => toast(e.message) })}>
          <RefreshCw aria-hidden className={refresh.isPending ? 'spin' : undefined} /> {refresh.isPending ? 'Checking…' : 'Check now'}
        </button>
      </div>
      <div className="card-body funds-row">
        {shown.map((b) => <FundsTile key={b.platform} b={b} />)}
      </div>
    </div>
  );
}

function FundsTile({ b }: { b: AdBalance }) {
  const level = balanceLevel(b);
  const [editing, setEditing] = useState(false);
  const [amount, setAmount] = useState(String(b.left != null ? Math.round(b.left) : ''));
  const save = useSetGoogleBalance();
  const toast = useToast();
  const google = b.platform === 'google';
  // The bar shows the days left against two weeks, so a glance says how urgent it is.
  const fill = b.days_left == null ? (b.left && b.left > 0 ? 1 : 0) : Math.min(1, b.days_left / 14);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const n = Number(amount);
    if (!(n >= 0)) return toast('Type the amount in rupees');
    save.mutate(n, { onSuccess: () => (setEditing(false), toast('Google balance saved')), onError: (err) => toast(err.message) });
  };
  return (
    <div className={`funds-tile level-${level}`}>
      <div className="funds-top">
        <span className="funds-name">{NAMES[b.platform]}</span>
        <span className={`badge funds-badge level-${level}`}>{LEVEL_WORDS[level]}</span>
      </div>
      {b.source === 'meta_postpaid' ? (
        <>
          <div className="funds-big">{b.owed != null ? money(b.owed) : '–'}<span className="subtle"> owed</span></div>
          <p className="subtle">Meta charges your card after the spend, so there is no balance to run out. {b.display ?? ''}</p>
        </>
      ) : (
        <>
          <div className="funds-big">{b.left != null ? money(b.left) : '–'}<span className="subtle">{b.left != null ? ' left' : ''}</span></div>
          <div className="funds-bar" aria-hidden><span style={{ width: `${Math.round(fill * 100)}%` }} /></div>
          <p className="subtle">
            {b.days_left != null
              ? `About ${b.days_left < 1 ? 'less than a day' : `${Math.floor(b.days_left)} day${Math.floor(b.days_left) === 1 ? '' : 's'}`} at ${money(b.per_day)} a day (the last week's spend).`
              : b.left != null
                ? 'No spend in the last week.'
                : google
                  ? "Google doesn't tell apps a prepaid balance. Type what Google Ads → Billing shows, once; the app takes off the spend it syncs each day."
                  : b.error ?? 'Meta gave no balance for this account.'}
            {b.source === 'google_entered' && b.entered && ` From ${money(b.entered.amount)} typed ${fmtRelative(b.entered.at)}, less ${money(b.entered.spent_since)} spent since.`}
            {b.source === 'google_budget' && ' From your Google account budget (spending limit).'}
            {b.source === 'meta_cap' && ' Left under the account spending limit.'}
          </p>
        </>
      )}
      {b.error && b.source !== 'none' && <p className="warn">{b.error}</p>}
      <div className="btn-row">
        <a className={`btn btn-sm${level === 'low' || level === 'empty' ? ' btn-primary' : ''}`} href={b.add_funds_url} target="_blank" rel="noreferrer noopener">
          Add funds <ExternalLink aria-hidden />
        </a>
        {google && b.source !== 'google_budget' && !editing && (
          <button className="btn btn-sm" onClick={() => (setEditing(true), setAmount(String(b.left != null ? Math.round(b.left) : '')))}>{b.source === 'google_entered' ? 'Update the balance' : 'Type the balance'}</button>
        )}
      </div>
      {editing && (
        <form className="btn-row funds-form" onSubmit={submit}>
          <input className="input num" type="number" min={0} step={1} autoFocus value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Google Ads balance in rupees" placeholder="₹" />
          <button className="btn btn-sm btn-primary" disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</button>
          <button type="button" className="btn btn-sm" onClick={() => setEditing(false)}>Cancel</button>
        </form>
      )}
    </div>
  );
}
