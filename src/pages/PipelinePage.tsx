import { useMemo, useState, type DragEvent } from 'react';
import { Search } from 'lucide-react';
import { OPEN_STAGES, STAGES, STAGE_LABELS, STAGE_PROBABILITY, type Lead, type Stage } from '../../shared/domain.ts';
import { useLeads, useMeta, useUpdateLead } from '../api.ts';
import { daysSince, fmtCompactCurrency, fmtCurrency } from '../format.ts';
import { Owner, stageColor } from '../components/StageBadge.tsx';
import { NewLeadButton } from '../components/NewLeadButton.tsx';
import { useOpenLead } from '../components/LeadDrawer.tsx';
import { useToast } from '../components/Toast.tsx';

export function PipelinePage() {
  const { data: meta } = useMeta();
  const [owner, setOwner] = useState('');
  const [search, setSearch] = useState('');
  const [showClosed, setShowClosed] = useState(true);
  const { data: leads, isLoading, isError } = useLeads({ owner, sort: 'value', order: 'desc' });
  const update = useUpdateLead();
  const openLead = useOpenLead();
  const toast = useToast();
  const [dragId, setDragId] = useState<number | null>(null);
  const [overStage, setOverStage] = useState<Stage | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (leads ?? []).filter(
      (l) => !q || `${l.first_name} ${l.last_name} ${l.company}`.toLowerCase().includes(q),
    );
  }, [leads, search]);

  const columns = useMemo(() => {
    const visible = showClosed ? STAGES : OPEN_STAGES;
    return visible.map((stage) => {
      const items = filtered.filter((l) => l.stage === stage);
      return { stage, items, total: items.reduce((s, l) => s + l.value, 0) };
    });
  }, [filtered, showClosed]);

  const open = filtered.filter((l) => OPEN_STAGES.includes(l.stage));
  const openValue = open.reduce((s, l) => s + l.value, 0);
  const weighted = open.reduce((s, l) => s + l.value * STAGE_PROBABILITY[l.stage], 0);

  const moveLead = (lead: Lead, stage: Stage) => {
    if (lead.stage === stage) return;
    update.mutate(
      { id: lead.id, patch: { stage } },
      {
        onSuccess: () => toast(`Moved ${lead.first_name} ${lead.last_name} to ${STAGE_LABELS[stage]}`),
        onError: () => toast("Couldn't move the lead. Check your connection and try again."),
      },
    );
  };

  const onDrop = (e: DragEvent, stage: Stage) => {
    e.preventDefault();
    const id = Number(e.dataTransfer.getData('text/plain'));
    const lead = leads?.find((l) => l.id === id);
    if (lead) moveLead(lead, stage);
    setDragId(null);
    setOverStage(null);
  };

  return (
    <>
      <div className="page-header">
        <div>
          <h1>Pipeline</h1>
          <div className="stat-group num">
            <div><span className="stat-value">{open.length}</span><span className="stat-label">Open deals</span></div>
            <div><span className="stat-value">{fmtCurrency(openValue)}</span><span className="stat-label">In pipeline</span></div>
            <div><span className="stat-value">{fmtCurrency(weighted)}</span><span className="stat-label">Weighted by stage</span></div>
          </div>
        </div>
        <NewLeadButton />
      </div>

      <div className="toolbar">
        <div className="search">
          <Search size={15} aria-hidden />
          <input
            className="input"
            type="search"
            placeholder="Filter by name or company…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Filter deals"
          />
        </div>
        <select className="select" value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Filter by owner">
          <option value="">All owners</option>
          {meta?.owners.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        <label style={{ display: 'inline-flex', gap: 6, alignItems: 'center', fontSize: 13 }}>
          <input type="checkbox" checked={showClosed} onChange={(e) => setShowClosed(e.target.checked)} />
          Show won &amp; lost
        </label>
        <span className="spacer" />
        <span className="subtle hide-sm">Drag a card to another column to change its stage</span>
        <span className="subtle show-sm">Swipe between stages. Tap a card to change its stage.</span>
      </div>

      {isLoading && <div className="loading">Loading pipeline…</div>}
      {isError && <div className="empty">The pipeline couldn't be loaded. Check that the server is running, then refresh.</div>}

      {leads && (
        <div className="board">
          {columns.map(({ stage, items, total }) => (
            <section
              key={stage}
              className={`column${overStage === stage && dragId != null ? ' drop-target' : ''}`}
              style={{ ['--stage-color' as string]: stageColor(stage) }}
              aria-label={`${STAGE_LABELS[stage]} column`}
              onDragOver={(e) => {
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                if (overStage !== stage) setOverStage(stage);
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node)) setOverStage(null);
              }}
              onDrop={(e) => onDrop(e, stage)}
            >
              <header className="column-header">
                <div className="column-title">
                  <span className="stage-swatch" aria-hidden />
                  <span>{STAGE_LABELS[stage]}</span>
                  <span className="column-count num">{items.length}</span>
                </div>
                <div className="column-value num">{fmtCurrency(total)}</div>
              </header>
              <div className="column-cards">
                {items.length === 0 && <div className="column-empty">No deals</div>}
                {items.map((l) => (
                  <button
                    key={l.id}
                    className={`deal-card${dragId === l.id ? ' dragging' : ''}`}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData('text/plain', String(l.id));
                      e.dataTransfer.effectAllowed = 'move';
                      setDragId(l.id);
                    }}
                    onDragEnd={() => {
                      setDragId(null);
                      setOverStage(null);
                    }}
                    onClick={() => openLead(l.id)}
                  >
                    <div className="name">{l.first_name} {l.last_name}</div>
                    <div className="company">{l.company}</div>
                    <div className="meta">
                      <span className="value num">{fmtCompactCurrency(l.value)}</span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className="subtle" title="Days in this stage">{daysSince(l.stage_changed_at)}d</span>
                        <Owner name={l.owner} compact />
                      </span>
                    </div>
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </>
  );
}
