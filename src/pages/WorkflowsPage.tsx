import { Link } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { useWorkflows } from '../api.ts';
import { fmtNumber } from '../format.ts';
import { EmailStatusBar, ruleSentence, spanSentence, WorkflowStatusBadge } from '../components/WorkflowParts.tsx';

export function WorkflowsPage() {
  const { data: workflows, isLoading, isError } = useWorkflows();

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Workflows</h1>
          <p className="muted page-sub">Email sequences that bring quiet customers and leads back to the store.</p>
        </div>
        <div className="header-actions">
          <Link className="btn btn-primary" to="/workflows/new">
            <Plus aria-hidden /> New workflow
          </Link>
        </div>
      </div>

      <EmailStatusBar />

      {isLoading && <div className="loading">Loading workflows…</div>}
      {isError && <div className="empty">Workflows couldn't be loaded. Refresh to try again.</div>}
      {workflows?.length === 0 && (
        <div className="card empty">
          <p>No workflows yet.</p>
          <Link className="btn" to="/workflows/new" style={{ marginTop: 12 }}>Create the first one</Link>
        </div>
      )}

      <div className="workflow-list">
        {workflows?.map((wf) => (
          <Link key={wf.id} to={`/workflows/${wf.id}`} className="card workflow-card">
            <div className="workflow-card-main">
              <div className="workflow-card-title">
                <h2>{wf.name}</h2>
                <WorkflowStatusBadge status={wf.status} />
              </div>
              {wf.description && <p className="muted">{wf.description}</p>}
              <p className="subtle">
                {ruleSentence(wf)} · {spanSentence(wf.steps)}
              </p>
            </div>
            <dl className="workflow-card-stats">
              <div><dt>Waiting to start</dt><dd className="num">{fmtNumber(wf.stats.waiting)}</dd></div>
              <div><dt>In sequence</dt><dd className="num">{fmtNumber(wf.stats.active)}</dd></div>
              <div><dt>Emails sent</dt><dd className="num">{fmtNumber(wf.stats.sent)}</dd></div>
              <div><dt>Ordered</dt><dd className={wf.stats.ordered ? 'num good' : 'num'}>{fmtNumber(wf.stats.ordered)}</dd></div>
            </dl>
          </Link>
        ))}
      </div>
    </>
  );
}
