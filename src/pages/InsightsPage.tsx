// Insights: customers, the website funnel, segments and competitors.
import { useSearchParams } from 'react-router-dom';
import { OverviewTab } from '../components/OverviewTab.tsx';
import { CompetitorsTab } from '../components/CompetitorsTab.tsx';
import { CustomersTab } from '../components/CustomersTab.tsx';
import { FunnelTab } from '../components/FunnelTab.tsx';
import { SegmentsTab } from '../components/SegmentsTab.tsx';

const TABS = [
  ['overview', 'Overview', OverviewTab],
  ['customers', 'Customers', CustomersTab],
  ['segments', 'Segments', SegmentsTab],
  ['website', 'Website', FunnelTab],
  ['competitors', 'Competitors', CompetitorsTab],
] as const;

export function InsightsPage() {
  const [params, setParams] = useSearchParams();
  const tab = TABS.find(([k]) => k === params.get('tab')) ?? TABS[0];
  const Body = tab[2];
  return (
    <>
      <div className="page-header">
        <div>
          <h1>Insights</h1>
        </div>
      </div>
      <div className="toolbar">
        <div className="seg" role="group" aria-label="Section">
          {TABS.map(([k, label]) => (
            <button key={k} aria-pressed={tab[0] === k} onClick={() => setParams({ tab: k }, { replace: true })}>
              {label}
            </button>
          ))}
        </div>
      </div>
      <Body />
    </>
  );
}
