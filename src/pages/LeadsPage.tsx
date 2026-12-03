import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronsUpDown, Download, Search } from 'lucide-react';
import { SOURCES, SOURCE_LABELS, STAGES, STAGE_LABELS, type Lead, type Source, type Stage } from '../../shared/domain.ts';
import { useLeads, useMeta, type LeadFilters } from '../api.ts';
import { fmtCurrency, fmtDate, fmtNumber, fmtRelative } from '../format.ts';
import { Owner, StageBadge } from '../components/StageBadge.tsx';
import { NewLeadButton } from '../components/NewLeadButton.tsx';
import { StoreSync } from '../components/StoreSync.tsx';
import { useOpenLead } from '../components/LeadDrawer.tsx';

type SortKey = 'last_name' | 'company' | 'stage' | 'value' | 'owner' | 'created_at';

function useDebounced<T>(value: T, ms = 250) {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}

function exportCsv(leads: Lead[]) {
  const cols: (keyof Lead)[] = [
    'first_name', 'last_name', 'email', 'phone', 'company', 'title', 'stage', 'value', 'source', 'owner',
    'expected_close_date', 'created_at', 'notes',
  ];
  const esc = (v: unknown) => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [cols.join(','), ...leads.map((l) => cols.map((c) => esc(l[c])).join(','))].join('\n');
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `leads-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
}

export function LeadsPage() {
  const { data: meta } = useMeta();
  const openLead = useOpenLead();
  const [search, setSearch] = useState('');
  const [stage, setStage] = useState<Stage | ''>('');
  const [source, setSource] = useState<Source | ''>('');
  const [owner, setOwner] = useState('');
  const [sort, setSort] = useState<SortKey>('created_at');
  const [order, setOrder] = useState<'asc' | 'desc'>('desc');
  const debouncedSearch = useDebounced(search);

  const filters: LeadFilters = { search: debouncedSearch, stage, source, owner, sort, order };
  const { data: leads, isLoading, isError } = useLeads(filters);

  const totalValue = useMemo(() => (leads ?? []).reduce((s, l) => s + l.value, 0), [leads]);
  const hasFilters = !!(search || stage || source || owner);

  const toggleSort = (key: SortKey) => {
    if (sort === key) setOrder(order === 'asc' ? 'desc' : 'asc');
    else {
      setSort(key);
      setOrder(key === 'value' || key === 'created_at' ? 'desc' : 'asc');
    }
  };

  const sortHeader = (k: SortKey, label: string, right = false, extra = '') => (
    <th className={[right ? 'right' : '', extra].filter(Boolean).join(' ') || undefined} aria-sort={sort === k ? (order === 'asc' ? 'ascending' : 'descending') : 'none'}>
      <button className="th-sort" onClick={() => toggleSort(k)}>
        {label}
        {sort === k ? (order === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />) : <ChevronsUpDown size={12} opacity={0.4} />}
      </button>
    </th>
  );

  return (
    <>
      <div className="page-header">
        <h1>Leads</h1>
        <div className="header-actions">
          <button className="btn" onClick={() => leads && exportCsv(leads)} disabled={!leads?.length}>
            <Download size={15} aria-hidden /> <span className="hide-sm">Export CSV</span><span className="show-sm">CSV</span>
          </button>
          <NewLeadButton />
        </div>
      </div>

      <StoreSync />

      <div className="toolbar">
        <div className="search">
          <Search size={15} aria-hidden />
          <input
            className="input"
            type="search"
            placeholder="Search by name, email or company"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search leads"
          />
        </div>
        <select className="select" value={stage} onChange={(e) => setStage(e.target.value as Stage | '')} aria-label="Filter by stage">
          <option value="">All stages</option>
          {STAGES.map((s) => <option key={s} value={s}>{STAGE_LABELS[s]}</option>)}
        </select>
        <select className="select" value={source} onChange={(e) => setSource(e.target.value as Source | '')} aria-label="Filter by source">
          <option value="">All sources</option>
          {SOURCES.map((s) => <option key={s} value={s}>{SOURCE_LABELS[s]}</option>)}
        </select>
        <select className="select" value={owner} onChange={(e) => setOwner(e.target.value)} aria-label="Filter by owner">
          <option value="">All owners</option>
          {meta?.owners.map((o) => <option key={o} value={o}>{o}</option>)}
        </select>
        {hasFilters && (
          <button className="btn btn-ghost btn-sm" onClick={() => { setSearch(''); setStage(''); setSource(''); setOwner(''); }}>
            Clear filters
          </button>
        )}
      </div>

      <div className="card">
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                {sortHeader("last_name", "Name")}
                {sortHeader("company", "Company", false, 'hide-sm')}
                {sortHeader("stage", "Stage")}
                {sortHeader("value", "Value", true)}
                {sortHeader("owner", "Owner", false, 'hide-sm')}
                <th className="hide-sm">Source</th>
                {sortHeader("created_at", "Created", false, 'hide-sm')}
              </tr>
            </thead>
            <tbody>
              {leads?.map((l) => (
                <tr
                  key={l.id}
                  className="clickable"
                  tabIndex={0}
                  onClick={() => openLead(l.id)}
                  onKeyDown={(e) => e.key === 'Enter' && openLead(l.id)}
                >
                  <td>
                    <div className="cell-primary">{l.first_name} {l.last_name}</div>
                    <div className="cell-secondary hide-sm">{l.email}</div>
                    <div className="cell-secondary show-sm">{l.company}</div>
                  </td>
                  <td className="hide-sm">
                    <div>{l.company}</div>
                    {l.title && <div className="cell-secondary">{l.title}</div>}
                  </td>
                  <td><StageBadge stage={l.stage} /></td>
                  <td className="right num">{fmtCurrency(l.value)}</td>
                  <td className="hide-sm"><Owner name={l.owner} /></td>
                  <td className="muted hide-sm">{SOURCE_LABELS[l.source]}</td>
                  <td className="muted hide-sm" title={fmtDate(l.created_at)}>{fmtRelative(l.created_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {isLoading && <div className="loading">Loading leads…</div>}
        {isError && <div className="empty">Leads couldn't be loaded. Check that the server is running, then refresh.</div>}
        {leads && leads.length === 0 && (
          <div className="empty">{hasFilters ? 'No leads match these filters.' : 'No leads yet. Create your first one.'}</div>
        )}
        {leads && leads.length > 0 && (
          <div className="table-footer num">
            {fmtNumber(leads.length)} {leads.length === 1 ? 'lead' : 'leads'}, worth {fmtCurrency(totalValue)} in total
          </div>
        )}
      </div>
    </>
  );
}
