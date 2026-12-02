import { RefreshCw, ShoppingBag } from 'lucide-react';
import { useRunStoreSync, useStoreSync } from '../api.ts';
import { fmtRelative } from '../format.ts';
import { useToast } from './Toast.tsx';

/** Shows the online-store connection and lets the team pull new customers and orders on demand. */
export function StoreSync() {
  const { data } = useStoreSync();
  const run = useRunStoreSync();
  const toast = useToast();
  if (!data?.configured) return null;

  const busy = data.running || run.isPending;
  const last = data.last;

  let status: string;
  if (data.blockedReason) status = data.blockedReason;
  else if (busy) status = 'Syncing customers and orders…';
  else if (!last) status = 'Not synced yet.';
  else if (!last.ok) status = `Last sync failed: ${last.message}`;
  else status = `Last synced ${fmtRelative(last.at)}. ${last.message}`;

  return (
    <div className={`store-sync${last && !last.ok ? ' failed' : ''}`}>
      <ShoppingBag size={16} aria-hidden />
      <span>
        <strong>Online store</strong> <span className="muted">{status}</span>
      </span>
      <button
        className="btn btn-sm"
        disabled={busy || !!data.blockedReason}
        onClick={() =>
          run.mutate(undefined, {
            onSuccess: (s) => toast(s.last?.ok ? s.last.message : "Sync didn't finish. See the message above."),
            onError: (e) => toast(e.message),
          })
        }
      >
        <RefreshCw size={14} aria-hidden className={busy ? 'spin' : undefined} />
        {busy ? 'Syncing…' : 'Sync now'}
      </button>
    </div>
  );
}
