import { lazy, Suspense, useEffect } from 'react';
import { NavLink, Navigate, Route, Routes } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { BarChart3, Boxes, CookingPot, KanbanSquare, LogOut, Truck, Users, Workflow } from 'lucide-react';
import { LeadsPage } from './pages/LeadsPage.tsx';
import { PipelinePage } from './pages/PipelinePage.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { WorkflowsPage } from './pages/WorkflowsPage.tsx';
import { WorkflowDetailPage } from './pages/WorkflowDetailPage.tsx';
import { WorkflowEditorPage } from './pages/WorkflowEditorPage.tsx';
import { InventoryPage } from './pages/InventoryPage.tsx';
import { ItemDetailPage } from './pages/ItemDetailPage.tsx';
import { PurchasesPage } from './pages/PurchasesPage.tsx';
import { PurchaseFormPage } from './pages/PurchaseFormPage.tsx';
import { ProductionPage } from './pages/ProductionPage.tsx';
import { RecipeEditorPage } from './pages/RecipeEditorPage.tsx';
import { BatchStartPage } from './pages/BatchStartPage.tsx';
import { BatchDetailPage } from './pages/BatchDetailPage.tsx';
import { LeadDrawer } from './components/LeadDrawer.tsx';
import { ToastProvider } from './components/Toast.tsx';
import { useAuth, useLogout, useMeta } from './api.ts';
import { setCurrency } from './format.ts';

// Charts are heavy, so the analytics page is loaded on demand.
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage.tsx').then((m) => ({ default: m.AnalyticsPage })));

const NAV = [
  { to: '/leads', label: 'Leads', icon: Users },
  { to: '/pipeline', label: 'Pipeline', icon: KanbanSquare },
  { to: '/workflows', label: 'Workflows', icon: Workflow },
  { to: '/analytics', label: 'Analytics', icon: BarChart3 },
  { to: '/inventory', label: 'Inventory', icon: Boxes, group: 'Production' },
  { to: '/production', label: 'Production', icon: CookingPot },
  { to: '/purchases', label: 'Purchases', icon: Truck },
];

export function App() {
  const qc = useQueryClient();
  const { data: auth, isLoading, isError } = useAuth();

  // Any API call that comes back 401 (e.g. an expired session) sends the user to sign in.
  useEffect(() => {
    const onUnauthorized = () => qc.invalidateQueries({ queryKey: ['auth'] });
    window.addEventListener('crm:unauthorized', onUnauthorized);
    return () => window.removeEventListener('crm:unauthorized', onUnauthorized);
  }, [qc]);

  if (isLoading) return <div className="loading">Loading…</div>;
  if (isError) return <div className="empty">The CRM server can't be reached. Check your connection, then refresh.</div>;
  if (auth?.required && !auth.authenticated) return <LoginPage />;
  return <Workspace showSignOut={!!auth?.required} />;
}

function Workspace({ showSignOut }: { showSignOut: boolean }) {
  const { data: meta } = useMeta();
  const logout = useLogout();
  if (!meta) return <div className="loading">Loading…</div>;
  setCurrency(meta.currency); // before anything renders money

  return (
    <ToastProvider>
      <div className="shell">
        <aside className="sidebar" aria-label="Main navigation">
          <div className="brand">
            <span className="brand-mark" aria-hidden>
              KJ
            </span>
            <span className="brand-name">
              Kochin Jerky
              <span className="brand-sub">Customers, sales and stock</span>
            </span>
          </div>
          <nav className="nav">
            {NAV.map(({ to, label, icon: Icon, group }) => [
              group && <span key={group} className="nav-group hide-sm">{group}</span>,
              <NavLink key={to} to={to} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
                <Icon aria-hidden />
                <span>{label}</span>
              </NavLink>,
            ])}
          </nav>
          {showSignOut && (
            <button className="nav-link sign-out" onClick={() => logout.mutate()} disabled={logout.isPending}>
              <LogOut aria-hidden />
              <span>Sign out</span>
            </button>
          )}
        </aside>
        <main className="main">
          <Routes>
            <Route path="/" element={<Navigate to="/leads" replace />} />
            <Route path="/leads" element={<LeadsPage />} />
            <Route path="/pipeline" element={<PipelinePage />} />
            <Route path="/workflows" element={<WorkflowsPage />} />
            <Route path="/workflows/new" element={<WorkflowEditorPage />} />
            <Route path="/workflows/:id" element={<WorkflowDetailPage />} />
            <Route path="/workflows/:id/edit" element={<WorkflowEditorPage />} />
            <Route path="/inventory" element={<InventoryPage />} />
            <Route path="/inventory/:id" element={<ItemDetailPage />} />
            <Route path="/purchases" element={<PurchasesPage />} />
            <Route path="/purchases/new" element={<PurchaseFormPage />} />
            <Route path="/production" element={<ProductionPage />} />
            <Route path="/production/recipes" element={<ProductionPage />} />
            <Route path="/production/recipes/:productId" element={<RecipeEditorPage />} />
            <Route path="/production/new" element={<BatchStartPage />} />
            <Route path="/production/:id" element={<BatchDetailPage />} />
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
