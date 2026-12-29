import { useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, CheckCheck, Copy, Trash2 } from 'lucide-react';
import { useClearResolvedErrors, useErrors, useHealth, useResolveError } from '../api.ts';
import { fmtRelative } from '../format.ts';
import { useToast } from '../components/Toast.tsx';
import type { ErrorEntry } from '../../shared/error-log.ts';

/** What has stopped or looks wrong right now, and when each background job last worked. */
function FeedHealth() {
  const { data } = useHealth();
  if (!data) return null;
  return (
    <section className="card">
      <div className="card-header">
        <h2>Feeds and jobs</h2>
        <span className="subtle">{data.problems.length ? `${data.problems.length} need a look` : 'All working'}</span>
      </div>
      <div className="card-body">
        {data.problems.map((p) => (
          <p key={p.id}>
            <strong className={p.kind === 'stopped' ? 'warn' : undefined}>{p.title}.</strong> {p.detail} {p.link && p.link !== '/errors' && <Link to={p.link}>Open</Link>}
          </p>
        ))}
        <details>
          <summary className="subtle">When each job last worked ({data.jobs.length})</summary>
          {data.jobs.map((j) => (
            <p key={j.job} className={j.stopped ? 'warn' : 'subtle'}>
              {j.job}: {j.last_ok_at ? fmtRelative(j.last_ok_at) : 'not yet'}
              {j.fails > 0 && ` · ${j.fails} failures in a row: ${j.last_error}`}
            </p>
          ))}
          {!data.jobs.length && <p className="subtle">No scheduled jobs are running on this server.</p>}
        </details>
      </div>
    </section>
  );
}

/** Problems the CRM ran into (Google and Meta refusals, failed syncs, background jobs), kept to read and fix. */
export function ErrorLogPage() {
  const [openOnly, setOpenOnly] = useState(true);
  const [area, setArea] = useState('');
  const { data, isLoading } = useErrors(openOnly);
  const resolve = useResolveError();
  const clear = useClearResolvedErrors();
  const toast = useToast();
  const all = data?.errors ?? [];
  const areas = [...new Set(all.map((e) => e.area))].sort();
  const list = area ? all.filter((e) => e.area === area) : all;
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Error log</h1>
          <p className="muted">What went wrong, where, and what to do about it. The same problem again only counts up. Mark one fixed once it's sorted.</p>
        </div>
        <div className="header-actions">
          {openOnly && !!data?.open && (
            <button className="btn" disabled={resolve.isPending} onClick={() => window.confirm(`Mark all ${data.open} as fixed?`) && resolve.mutate('all')}>
              <CheckCheck aria-hidden /> Mark all fixed
            </button>
          )}
          {!openOnly && (
            <button className="btn" disabled={clear.isPending} onClick={() => window.confirm('Delete every entry marked fixed?') && clear.mutate(undefined, { onSuccess: () => toast('Fixed entries deleted') })}>
              <Trash2 aria-hidden /> Delete fixed ones
            </button>
          )}
        </div>
      </div>
      <div className="toolbar">
        <div className="seg" role="group" aria-label="Show">
          <button aria-pressed={openOnly} onClick={() => setOpenOnly(true)}>To fix{data && openOnly ? ` (${data.open})` : ''}</button>
          <button aria-pressed={!openOnly} onClick={() => setOpenOnly(false)}>All, with fixed ones</button>
        </div>
        {areas.length > 1 && (
          <select className="input" value={area} onChange={(e) => setArea(e.target.value)} aria-label="Area">
            <option value="">Every area</option>
            {areas.map((a) => <option key={a}>{a}</option>)}
          </select>
        )}
      </div>
      <FeedHealth />
      {isLoading && <div className="loading">Loading…</div>}
      {data && !list.length && <div className="empty">{openOnly ? 'Nothing to fix. Problems show up here as they happen.' : 'No errors kept.'}</div>}
      <div className="error-list">
        {list.map((e) => <ErrorCard key={e.id} e={e} onResolve={() => resolve.mutate(e.id)} busy={resolve.isPending} />)}
      </div>
    </>
  );
}

function ErrorCard({ e, onResolve, busy }: { e: ErrorEntry; onResolve: () => void; busy: boolean }) {
  const [open, setOpen] = useState(false);
  const toast = useToast();
  const copy = () => {
    const text = `${e.area} · ${e.title}\n${e.message}\nFirst ${e.at}, last ${e.last_at}, ${e.count}×\n${e.details ?? ''}`;
    navigator.clipboard.writeText(text).then(() => toast('Copied: paste it to whoever is fixing it'), () => toast("Couldn't copy"));
  };
  return (
    <div className={`card error-card${e.resolved_at ? ' is-fixed' : ''}`}>
      <div className="card-body">
        <div className="error-head">
          <span className="badge">{e.area}</span>
          <span className="subtle">
            {fmtRelative(e.last_at)}
            {e.count > 1 && ` · ${e.count} times since ${fmtRelative(e.at)}`}
            {e.resolved_at && ` · fixed ${fmtRelative(e.resolved_at)}`}
          </span>
        </div>
        <p className="error-msg">{e.message}</p>
        {e.hint && <p className="error-hint"><strong>What to do:</strong> {e.hint}</p>}
        <p className="subtle error-where">{e.title}</p>
        <div className="btn-row">
          {e.link && <Link className="btn btn-sm btn-primary" to={e.link}>Open where to fix it</Link>}
          {!e.resolved_at && <button className="btn btn-sm" disabled={busy} onClick={onResolve}><Check aria-hidden /> Mark fixed</button>}
          {e.details && <button className="btn btn-sm" onClick={() => setOpen(!open)}>{open ? 'Hide details' : 'Details'}</button>}
          <button className="btn btn-sm" onClick={copy}><Copy aria-hidden /> Copy</button>
        </div>
        {open && e.details && <pre className="error-details">{e.details}</pre>}
      </div>
    </div>
  );
}
