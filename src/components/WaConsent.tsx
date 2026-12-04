import { useWaContact, useWaSetOptIn } from '../api.ts';
import { fmtDate } from '../format.ts';
import { useToast } from './Toast.tsx';

/** "WhatsApp offers" row for a detail list: shows consent and lets the team record it. */
export function WaConsentRow({ phone, name }: { phone: string | null; name: string }) {
  const { data: c, isLoading } = useWaContact(phone);
  const set = useWaSetOptIn();
  const toast = useToast();
  if (!phone) return null;
  let body: React.ReactNode;
  if (isLoading) body = '…';
  else if (!c) body = 'Not an Indian mobile number';
  else if (c.opted_out_at) body = `Replied STOP on ${fmtDate(c.opted_out_at)}`;
  else if (c.marketing_opted_out_at) body = `Stopped offers on ${fmtDate(c.marketing_opted_out_at)}`;
  else if (c.opt_in_at)
    body = (
      <>
        Agreed {fmtDate(c.opt_in_at)}{' '}
        <button className="link-btn" disabled={set.isPending} onClick={() => set.mutate({ phone, opt_in: false }, { onSuccess: () => toast('Removed from WhatsApp offers') })}>
          Remove
        </button>
      </>
    );
  else
    body = (
      <>
        Not agreed{' '}
        <button
          className="link-btn"
          disabled={set.isPending}
          onClick={() => {
            if (confirm(`Record that ${name} agreed to get offers on WhatsApp?`))
              set.mutate({ phone, name, opt_in: true }, { onSuccess: () => toast('Recorded: agreed to WhatsApp offers'), onError: (e) => toast(e.message) });
          }}
        >
          They agreed
        </button>
      </>
    );
  return (
    <div>
      <dt>WhatsApp offers</dt>
      <dd>{body}</dd>
    </div>
  );
}
