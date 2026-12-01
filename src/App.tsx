import { lazy, Suspense } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { BarChart3, KanbanSquare, TrendingUp, Users } from 'lucide-react';
import { LeadsPage } from './pages/LeadsPage.tsx';
import { PipelinePage } from './pages/PipelinePage.tsx';
import { LeadDrawer } from './components/LeadDrawer.tsx';
import { ToastProvider } from './components/Toast.tsx';

// Charts are heavy, so the analytics page is loaded on demand.
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage.tsx').then((m) => ({ default: m.AnalyticsPage })));

const NAV = [
  { to: '/leads', label: 'Leads', icon: Users },
  { to: '/pipeline', label: 'Pipeline', icon: KanbanSquare },
  { to: '/analytics', label: 'Analytics', icon: BarChart3 },
];

export function App() {
  return (
    <ToastProvider>
      <div className="shell">
        <aside className="sidebar" aria-label="Main navigation">
          <div className="brand">
            <span className="brand-mark" aria-hidden>
              <TrendingUp size={16} />
            </span>
            CRM
          </div>
          {NAV.map(({ to, label, icon: Icon }) => (
            <NavLink key={to} to={to} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
              <Icon size={17} aria-hidden />
              {label}
            </NavLink>
          ))}
          <div className="sidebar-footer subtle">v1.0</div>
        </aside>
        <main className="main">
          <Routes>
            <Route path="/" element={<Navigate to="/leads" replace />} />
            <Route path="/leads" element={<LeadsPage />} />
            <Route path="/pipeline" element={<PipelinePage />} />
            <Route
              path="/analytics"
              element={
                <Suspense fallback={<div className="loading">Loading…</div>}>
                  <AnalyticsPage />
                </Suspense>
              }
            />
            <Route path="*" element={<Navigate to="/leads" replace />} />
          </Routes>
        </main>
      </div>
      <LeadDrawer />
    </ToastProvider>
  );
}
