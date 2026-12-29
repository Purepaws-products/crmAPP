import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  ArrowRightLeft,
  Calendar,
  Mail,
  MessageSquare,
  Pencil,
  Phone,
  Send,
  ShoppingBag,
  Sparkles,
  StickyNote,
  Trash2,
  X,
} from 'lucide-react';
import {
  MANUAL_ACTIVITY_TYPES,
  SOURCE_LABELS,
  STAGES,
  STAGE_LABELS,
  type ActivityType,
} from '../../shared/domain.ts';
import { useAddActivity, useDeleteLead, useLead, useUnsubscribeLead, useUpdateLead } from '../api.ts';
import { CustomerData } from './CustomerData.tsx';
import { WaConsentRow } from './WaConsent.tsx';
import { fmtCurrency, fmtDate, fmtRelative } from '../format.ts';
import { LeadForm, leadToInput } from './LeadForm.tsx';
import { OrderText } from './OrderText.tsx';
import { Owner, StageBadge, stageColor } from './StageBadge.tsx';
import { useToast } from './Toast.tsx';

export const ACTIVITY_LABELS: Record<ActivityType, string> = {
  note: 'Note',
  call: 'Call',
  email: 'Email',
  meeting: 'Meeting',
  stage_change: 'Stage change',
  created: 'Created',
  order: 'Store order',
  automation: 'Workflow',
};

export const ACTIVITY_ICONS: Record<ActivityType, typeof Mail> = {
  note: StickyNote,
  call: Phone,
  email: Mail,
  meeting: Calendar,
  stage_change: ArrowRightLeft,
  created: Sparkles,
  order: ShoppingBag,
  automation: Send,
};

/** Open the lead drawer from anywhere. The lead id lives in the URL (?lead=12) so it is linkable. */
export function useOpenLead() {
  const [, setParams] = useSearchParams();
  return useCallback(
    (id: number | null) =>
      setParams((p) => {
        const next = new URLSearchParams(p);
        if (id == null) next.delete('lead');
        else next.set('lead', String(id));
        return next;
      }),
    [setParams],
  );
}

export function LeadDrawer() {
  const [params] = useSearchParams();
  const raw = params.get('lead');
  const id = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const openLead = useOpenLead();
  const close = useCallback(() => openLead(null), [openLead]);

  useEffect(() => {
    if (id == null) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [id, close]);

  if (id == null) return null;
  return (
    <>
      <div className="overlay" onClick={close} />
      <aside className="drawer" role="dialog" aria-modal="true" aria-label="Lead details">
        <DrawerContent key={id} id={id} onClose={close} />
      </aside>
    </>
  );
}

function DrawerContent({ id, onClose }: { id: number; onClose: () => void }) {
  const { data: lead, isLoading, isError } = useLead(id);
  const update = useUpdateLead();
  const del = useDeleteLead();
  const unsubscribe = useUnsubscribeLead();
  const toast = useToast();
  const [editing, setEditing] = useState(false);

  if (isLoading) return <div className="loading">Loading…</div>;
  if (isError || !lead)
    return (
      <div className="empty">
        <p>This lead could not be found.</p>
        <button className="btn" style={{ marginTop: 12 }} onClick={onClose}>Close</button>
      </div>
    );

  const name = `${lead.first_name} ${lead.last_name}`;

  if (editing) {
    return (
      <>
        <div className="drawer-header">
          <div style={{ flex: 1 }}><h2>Edit {name}</h2></div>
          <button className="icon-btn" onClick={() => setEditing(false)} aria-label="Cancel editing"><X size={18} /></button>
        </div>
        <div className="drawer-body">
          <LeadForm
            formId="edit-lead"
            initial={leadToInput(lead)}
            onSubmit={async (input) => {
              await update.mutateAsync({ id, patch: input });
              setEditing(false);
              toast('Lead updated');
            }}
          />
        </div>
        <div className="drawer-footer">
          <span />
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn" onClick={() => setEditing(false)}>Cancel</button>
            <button className="btn btn-primary" type="submit" form="edit-lead" disabled={update.isPending}>
              {update.isPending ? 'Saving…' : 'Save changes'}
            </button>
          </div>
        </div>
      </>
    );
  }

  const handleDelete = async () => {
    if (!window.confirm(`Delete ${name}? This also removes their activity history and cannot be undone.`)) return;
    await del.mutateAsync(id);
    toast(`Deleted ${name}`);
    onClose();
  };

  return (
    <>
      <div className="drawer-header">
        <div style={{ flex: 1, minWidth: 0 }}>
          <h2>{name}</h2>
          <p className="muted">
            {lead.title ? `${lead.title} at ${lead.company}` : lead.company}
          </p>
          <div style={{ marginTop: 10, display: 'flex', gap: 10, alignItems: 'center' }}>
            <StageBadge stage={lead.stage} />
            <span className="num" style={{ fontWeight: 600 }}>{fmtCurrency(lead.value)}</span>
          </div>
        </div>
        <button className="icon-btn" onClick={() => setEditing(true)} aria-label="Edit lead"><Pencil size={18} /></button>
        <button className="icon-btn" onClick={onClose} aria-label="Close"><X size={18} /></button>
      </div>

      <div className="drawer-body">
        <section>
          <div className="section-title">Stage</div>
          <div className="stage-picker" role="group" aria-label="Change stage">
            {STAGES.map((s) => (
              <button
                key={s}
                aria-pressed={lead.stage === s}
                disabled={update.isPending}
                onClick={() =>
                  lead.stage !== s &&
                  update.mutate(
                    { id, patch: { stage: s } },
                    { onSuccess: () => toast(`Moved to ${STAGE_LABELS[s]}`) },
                  )
                }
              >
                <span className="badge-dot" style={{ width: 8, height: 8, borderRadius: '50%', background: stageColor(s) }} aria-hidden />
                {STAGE_LABELS[s]}
              </button>
            ))}
          </div>
        </section>

        <section>
          <div className="section-title">Details</div>
          <dl className="detail-grid">
            <div><dt>Email</dt><dd><a href={`mailto:${lead.email}`}>{lead.email}</a></dd></div>
            <div><dt>Phone</dt><dd>{lead.phone ? <a href={`tel:${lead.phone}`}>{lead.phone}</a> : '–'}</dd></div>
            <div><dt>Owner</dt><dd><Owner name={lead.owner} /></dd></div>
            <div><dt>Source</dt><dd>{SOURCE_LABELS[lead.source] ?? lead.source}</dd></div>
            {lead.external_source === 'woocommerce' && (
              <div>
                <dt>Store orders</dt>
                <dd>
                  {lead.orders_count === 0
                    ? 'No paid orders yet'
                    : `${lead.orders_count} paid, last on ${fmtDate(lead.last_order_at)}`}
                </dd>
              </div>
            )}
            <div>
              <dt>Marketing emails</dt>
              <dd>
                {lead.email_opt_out_at ? (
                  `Unsubscribed ${fmtDate(lead.email_opt_out_at)}`
                ) : (
                  <>
                    Subscribed{' '}
                    <button
                      className="link-btn"
                      disabled={unsubscribe.isPending}
                      onClick={() => {
                        if (confirm(`Stop all marketing emails to ${name}? This can't be undone from the CRM.`))
                          unsubscribe.mutate(lead.id, { onSuccess: () => toast('Unsubscribed from marketing emails') });
                      }}
                    >
                      Unsubscribe
                    </button>
                  </>
                )}
              </dd>
            </div>
            <WaConsentRow phone={lead.phone} name={name} />
            <div><dt>Expected close</dt><dd>{fmtDate(lead.expected_close_date)}</dd></div>
            <div><dt>Created</dt><dd>{fmtDate(lead.created_at)}</dd></div>
            {lead.closed_at && <div><dt>Closed</dt><dd>{fmtDate(lead.closed_at)}</dd></div>}
            <div><dt>Last updated</dt><dd>{fmtRelative(lead.updated_at)}</dd></div>
          </dl>
          {lead.notes && (
            <div style={{ marginTop: 14 }}>
              <dt className="subtle">Notes</dt>
              <p style={{ whiteSpace: 'pre-wrap', marginTop: 2 }}>{lead.notes}</p>
            </div>
          )}
        </section>

        <section>
          <div className="section-title">Activity</div>
          <ActivityForm leadId={id} />
          <ul className="timeline">
            {lead.activities.map((a) => {
              const Icon = ACTIVITY_ICONS[a.type] ?? MessageSquare;
              return (
                <li key={a.id}>
                  <span className="feed-icon" title={ACTIVITY_LABELS[a.type]}>
                    <Icon size={14} aria-hidden />
                    <span className="sr-only">{ACTIVITY_LABELS[a.type]}</span>
                  </span>
                  <div>
                    <div className="feed-text"><OrderText text={a.description} /></div>
                    <div className="t-time" title={new Date(a.created_at).toLocaleString()}>
                      {fmtRelative(a.created_at)}
                    </div>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
        <CustomerData leadId={lead.id} onErased={() => (toast('Customer erased'), onClose())} />
      </div>

      <div className="drawer-footer">
        <button className="btn btn-danger" onClick={handleDelete} disabled={del.isPending}>
          <Trash2 size={15} aria-hidden /> Delete
        </button>
        <button className="btn" onClick={() => setEditing(true)}>
          <Pencil size={15} aria-hidden /> Edit
        </button>
      </div>
    </>
  );
}

function ActivityForm({ leadId }: { leadId: number }) {
  const [type, setType] = useState<(typeof MANUAL_ACTIVITY_TYPES)[number]>('note');
  const [description, setDescription] = useState('');
  const add = useAddActivity();

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!description.trim()) return;
    add.mutate({ leadId, type, description }, { onSuccess: () => setDescription('') });
  };

  return (
    <form className="activity-form" onSubmit={submit}>
      <select className="select" value={type} onChange={(e) => setType(e.target.value as typeof type)} aria-label="Activity type">
        {MANUAL_ACTIVITY_TYPES.map((t) => (
          <option key={t} value={t}>{t[0].toUpperCase() + t.slice(1)}</option>
        ))}
      </select>
      <textarea
        className="textarea"
        rows={1}
        placeholder="Log a call, email, meeting or note…"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        aria-label="Activity description"
      />
      <button className="btn btn-primary" disabled={add.isPending || !description.trim()}>Log</button>
    </form>
  );
}
