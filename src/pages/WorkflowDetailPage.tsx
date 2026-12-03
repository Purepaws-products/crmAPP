import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Pause, Pencil, Play, Trash2 } from 'lucide-react';
import type { WorkflowDetail } from '../../shared/domain.ts';
import { useDeleteWorkflow, useEmailStatus, useRemoveEnrollment, useSetWorkflowStatus, useWorkflow } from '../api.ts';
import { fmtDate, fmtNumber, fmtRelative, fmtUpcoming } from '../format.ts';
import { Modal } from '../components/Modal.tsx';
import { useOpenLead } from '../components/LeadDrawer.tsx';
import { useToast } from '../components/Toast.tsx';
import {
  EmailPreview,
  EmailStatusBar,
  EnrollmentBadge,
  ruleSentence,
  SendTestForm,
  sendDays,
  spanSentence,
  WorkflowStatusBadge,
} from '../components/WorkflowParts.tsx';

export function WorkflowDetailPage() {
  const { id: raw } = useParams();
  const id = raw && /^\d+$/.test(raw) ? Number(raw) : null;
  const { data: wf, isLoading, isError } = useWorkflow(id);

  if (isLoading) return <div className="loading">Loading workflow…</div>;
  if (isError || !wf)
    return (
      <div className="empty">
        <p>This workflow could not be found.</p>
        <Link className="btn" to="/workflows" style={{ marginTop: 12 }}>Back to workflows</Link>
      </div>
    );
  return <Detail wf={wf} />;
}

function Detail({ wf }: { wf: WorkflowDetail }) {
  const navigate = useNavigate();
  const toast = useToast();
  const openLead = useOpenLead();
  const { data: email } = useEmailStatus();
  const setStatus = useSetWorkflowStatus();
  const del = useDeleteWorkflow();
  const remove = useRemoveEnrollment();
  const [previewAt, setPreviewAt] = useState<number | null>(null);
  const days = sendDays(wf.steps);
  const canSend = !!email?.configured && !email.blockedReason;

  const turnOn = () => {
    const n = wf.stats.waiting;
    const msg =
      `Turn on "${wf.name}"?\n\n${fmtNumber(n)} ${n === 1 ? 'person matches' : 'people match'} right now and will start the sequence. ` +
      `Emails go out during sending hours, up to ${email?.dailyLimit ?? 0} a day across all workflows.`;
    if (!confirm(msg)) return;
    setStatus.mutate(
      { id: wf.id, status: 'active' },
      { onSuccess: () => toast('Workflow is on. The first emails go out on the next run.'), onError: (e) => toast(e.message) },
    );
  };

  const active = wf.enrollments.filter((e) => e.status === 'active').length;

  return (
    <>
      <Link to="/workflows" className="back-link"><ArrowLeft aria-hidden /> Workflows</Link>
      <div className="page-header">
        <div>
          <div className="title-row">
            <h1>{wf.name}</h1>
            <WorkflowStatusBadge status={wf.status} />
          </div>
          <p className="muted page-sub">{ruleSentence(wf)} · {spanSentence(wf.steps)}. Stops when they order or unsubscribe.</p>
        </div>
        <div className="header-actions">
          <button
            className="btn btn-ghost btn-danger"
            onClick={() => {
              if (confirm(`Delete "${wf.name}"? Its history is removed too. People in it get no more emails.`))
                del.mutate(wf.id, { onSuccess: () => { toast('Workflow deleted'); navigate('/workflows'); } });
            }}
          >
            <Trash2 aria-hidden /> Delete
          </button>
          <Link className="btn" to={`/workflows/${wf.id}/edit`}><Pencil aria-hidden /> Edit</Link>
          {wf.status === 'active' ? (
            <button
              className="btn"
              disabled={setStatus.isPending}
              onClick={() => setStatus.mutate({ id: wf.id, status: 'paused' }, { onSuccess: () => toast('Workflow paused. No more emails go out until you turn it back on.') })}
            >
              <Pause aria-hidden /> Pause
            </button>
          ) : (
            <button
              className="btn btn-primary"
              disabled={setStatus.isPending || !canSend}
              title={canSend ? undefined : 'Connect Resend first'}
              onClick={turnOn}
            >
              <Play aria-hidden /> Turn on
            </button>
          )}
        </div>
      </div>

      <EmailStatusBar />

      <div className="stat-group workflow-stats">
        <div><span className="stat-value num">{fmtNumber(wf.stats.waiting)}</span><span className="stat-label">Waiting to start</span></div>
        <div><span className="stat-value num">{fmtNumber(wf.stats.active)}</span><span className="stat-label">In sequence</span></div>
        <div><span className="stat-value num">{fmtNumber(wf.stats.sent)}</span><span className="stat-label">Emails sent</span></div>
        <div><span className={wf.stats.ordered ? 'stat-value num good' : 'stat-value num'}>{fmtNumber(wf.stats.ordered)}</span><span className="stat-label">Ordered</span></div>
        <div><span className="stat-value num">{fmtNumber(wf.stats.completed)}</span><span className="stat-label">Finished</span></div>
        <div><span className="stat-value num">{fmtNumber(wf.stats.unsubscribed)}</span><span className="stat-label">Unsubscribed</span></div>
      </div>

      <div className="grid-main">
        <div className="card">
          <div className="card-header"><h2>Emails</h2></div>
          <div className="card-body">
            <ol className="sequence">
              {wf.steps.map((s, i) => (
                <li key={i}>
                  <span className="sequence-day num">Day {days[i]}</span>
                  <div className="sequence-body">
                    <div className="sequence-subject">{s.subject}</div>
                    <p className="sequence-snippet">{s.body.replace(/\{\{\s*first_name\s*\}\}/gi, 'Asha').split('\n').filter(Boolean).slice(1, 2).join(' ')}</p>
                  </div>
                  <button className="btn btn-sm" onClick={() => setPreviewAt(i)}>Preview</button>
                </li>
              ))}
            </ol>
          </div>
        </div>

        <div className="card">
          <div className="card-header"><h2>Recent emails</h2></div>
          <div className="card-body" style={{ paddingTop: 4 }}>
            {wf.sends.length === 0 ? (
              <p className="subtle" style={{ paddingTop: 12 }}>Nothing sent yet.</p>
            ) : (
              <ul className="feed">
                {wf.sends.slice(0, 12).map((s) => (
                  <li key={s.id}>
                    <div style={{ minWidth: 0 }}>
                      <div className="feed-text">
                        {s.status === 'test' ? <span className="muted">Test to {s.to_email}</span> : (s.lead_name || s.to_email)}
                        {s.status === 'failed' && <span className="field-error"> · failed</span>}
                      </div>
                      <div className="feed-text muted">{s.subject}</div>
                      <div className="subtle">{fmtRelative(s.sent_at)}{s.error ? ` · ${s.error}` : ''}</div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      <div className="card">
        <div className="card-header">
          <h2>People</h2>
          <span className="subtle">{fmtNumber(active)} in sequence · {fmtNumber(wf.enrollments.length)} total</span>
        </div>
        {wf.enrollments.length === 0 ? (
          <div className="card-body">
            <p className="subtle">
              {wf.status === 'active'
                ? 'People join on the next run.'
                : `Nobody has joined yet. ${fmtNumber(wf.stats.waiting)} match the rules and will join when you turn it on.`}
            </p>
          </div>
        ) : (
          <div className="table-wrap" style={{ marginTop: 4 }}>
            <table className="table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Status</th>
                  <th className="right hide-sm">Emails sent</th>
                  <th>Next email</th>
                  <th className="hide-sm">Joined</th>
                  <th><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {wf.enrollments.map((e) => (
                  <tr key={e.id}>
                    <td>
                      <button className="link-btn cell-primary" onClick={() => openLead(e.lead_id)}>{e.lead_name || e.email}</button>
                      <div className="cell-secondary hide-sm">{e.email}</div>
                    </td>
                    <td><EnrollmentBadge status={e.status} /></td>
                    <td className="right num hide-sm">{e.next_step} of {wf.steps.length}</td>
                    <td>{e.status === 'active' ? (wf.status === 'active' ? fmtUpcoming(e.next_send_at) : 'Paused') : '–'}</td>
                    <td className="hide-sm">{fmtDate(e.enrolled_at)}</td>
                    <td className="right">
                      {e.status === 'active' && (
                        <button
                          className="btn btn-sm btn-ghost"
                          disabled={remove.isPending}
                          onClick={() =>
                            remove.mutate(
                              { workflowId: wf.id, enrollmentId: e.id },
                              { onSuccess: () => toast(`${e.lead_name || e.email} won't get more emails from this workflow`) },
                            )
                          }
                        >
                          Remove
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {previewAt != null && wf.steps[previewAt] && (
        <Modal title={`Email ${previewAt + 1} · Day ${days[previewAt]}`} onClose={() => setPreviewAt(null)}>
          <EmailPreview workflowId={wf.id} step={wf.steps[previewAt]} height={520} />
          <SendTestForm workflowId={wf.id} position={previewAt} enabled={canSend} />
        </Modal>
      )}
    </>
  );
}
