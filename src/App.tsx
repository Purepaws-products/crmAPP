import { lazy, Suspense, useEffect } from 'react';
import { mapPage } from './pages/map-transition.ts';
import { NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { House, LogOut } from 'lucide-react';
import { LeadsPage } from './pages/LeadsPage.tsx';
import { ProspectsPage } from './pages/ProspectsPage.tsx';
import { PipelinePage } from './pages/PipelinePage.tsx';
import { LoginPage } from './pages/LoginPage.tsx';
import { WorkflowsPage } from './pages/WorkflowsPage.tsx';
import { WhatsAppPage } from './pages/WhatsAppPage.tsx';
import { WhatsAppInbox } from './pages/WhatsAppInbox.tsx';
import { SocialInbox, SocialSettingsPage } from './pages/SocialPage.tsx';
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
import { HomePage } from './pages/HomePage.tsx';
import { NAV } from './nav.ts';
import { LeadDrawer } from './components/LeadDrawer.tsx';
import { ToastProvider } from './components/Toast.tsx';
import { useAuth, useErrorCount, useLogout, useMeta } from './api.ts';
import { useFundsLow } from './components/AdBalances.tsx';
import { setCurrency } from './format.ts';

// Charts are heavy, so the analytics page is loaded on demand.
const OrdersPage = lazy(() => import('./pages/OrdersPage.tsx').then((m) => ({ default: m.OrdersPage })));
// The staff stock app is a separate phone screen at /stock.
const StockApp = lazy(() => import('./pages/StockApp.tsx').then((m) => ({ default: m.StockApp })));
const MarketingPage = lazy(() => import('./pages/MarketingPage.tsx').then((m) => ({ default: m.MarketingPage })));
const AdIntelPage = lazy(() => import('./pages/AdIntel.tsx').then((m) => ({ default: m.AdIntelPage })));
const MarketingAnalysisPage = lazy(() => import('./pages/MarketingAnalysis.tsx').then((m) => ({ default: m.MarketingAnalysisPage })));
const BuyerMapPage = lazy(() => import('./pages/BuyerMap.tsx').then((m) => ({ default: m.BuyerMapPage })));
const AdTestsPage = lazy(() => import('./pages/MarketingTests.tsx').then((m) => ({ default: m.AdTestsPage })));
const AdTestPage = lazy(() => import('./pages/MarketingTests.tsx').then((m) => ({ default: m.AdTestPage })));
const GoogleTestsPage = lazy(() => import('./pages/MarketingGoogleTests.tsx').then((m) => ({ default: m.GoogleTestsPage })));
const GoogleTestPage = lazy(() => import('./pages/MarketingGoogleTests.tsx').then((m) => ({ default: m.GoogleTestPage })));
const ContentPage = lazy(() => import('./pages/ContentPage.tsx').then((m) => ({ default: m.ContentPage })));
const ContentPostPage = lazy(() => import('./pages/ContentPost.tsx').then((m) => ({ default: m.ContentPostPage })));
const ErrorLogPage = lazy(() => import('./pages/ErrorLogPage.tsx').then((m) => ({ default: m.ErrorLogPage })));
const MoneyPage = lazy(() => import('./pages/MoneyPage.tsx').then((m) => ({ default: m.MoneyPage })));
const AccountsPage = lazy(() => import('./pages/AccountsPage.tsx').then((m) => ({ default: m.AccountsPage })));
const InsightsPage = lazy(() => import('./pages/InsightsPage.tsx').then((m) => ({ default: m.InsightsPage })));
const AnalyticsPage = lazy(() => import('./pages/AnalyticsPage.tsx').then((m) => ({ default: m.AnalyticsPage })));

/** Phones start on the home screen; larger screens go straight to the sidebar sections. */
const isPhone = () => window.matchMedia('(max-width: 800px)').matches;
const START = () => (isPhone() ? '/home' : '/orders');

export function App() {
  const { pathname } = useLocation();
  if (pathname === '/stock' || pathname.startsWith('/stock/'))
    return (
      <Suspense fallback={<div className="loading">Loading…</div>}>
        <StockApp />
      </Suspense>
    );
  return <CrmApp />;
}

function CrmApp() {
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
  const { pathname } = useLocation();
  const errors = useErrorCount();
  const fundsLow = useFundsLow();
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
          {pathname !== '/home' && (
            <NavLink to="/home" className="home-btn show-sm" aria-label="Home: all sections">
              <House aria-hidden />
              <span>Home</span>
            </NavLink>
          )}
          <nav className="nav">
            {NAV.map(({ to, label, icon: Icon, group }) => [
              group && <span key={group} className="nav-group hide-sm">{group}</span>,
              <NavLink key={to} to={to} className={({ isActive }) => `nav-link${isActive && !(to === '/marketing' && (pathname === '/marketing/buyers-map' || pathname === '/marketing/insights')) ? ' active' : ''}`}>
                <Icon aria-hidden />
                <span>{label}</span>
                {to === '/errors' && !!errors.data?.open && <span className="nav-count" aria-label={`${errors.data.open} to fix`}>{errors.data.open}</span>}
                {to === '/marketing' && fundsLow && <span className="nav-count" title="An ad account is running out of money" aria-label="Add funds">₹</span>}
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
            <Route path="/" element={<Navigate to={START()} replace />} />
            <Route path="/home" element={<HomePage />} />
            <Route
              path="/orders"
              element={
                <Suspense fallback={<div className="loading">Loading…</div>}>
                  <OrdersPage />
                </Suspense>
              }
            />
            <Route path="/leads" element={<LeadsPage />} />
            <Route path="/prospects" element={<ProspectsPage />} />
            <Route path="/pipeline" element={<PipelinePage />} />
            <Route path="/whatsapp" element={<WhatsAppInbox />} />
            <Route path="/whatsapp/settings" element={<WhatsAppPage />} />
            <Route path="/social" element={<SocialInbox />} />
            <Route path="/social/settings" element={<SocialSettingsPage />} />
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
            <Route path="/insights" element={<Suspense fallback={<div className="loading">Loading…</div>}><InsightsPage /></Suspense>} />
            <Route
              path="/marketing"
              element={
                <Suspense fallback={<div className="loading">Loading…</div>}>
                  <MarketingPage />
                </Suspense>
              }
            />
            <Route path="/marketing/insights" element={<Suspense fallback={<div className="loading">Loading…</div>}><AdIntelPage /></Suspense>} />
            <Route path="/marketing/analysis" element={<Suspense fallback={<div className="loading">Loading…</div>}><MarketingAnalysisPage /></Suspense>} />
            <Route path="/marketing/tests" element={<Suspense fallback={<div className="loading">Loading…</div>}><AdTestsPage /></Suspense>} />
            <Route path="/marketing/tests/:id" element={<Suspense fallback={<div className="loading">Loading…</div>}><AdTestPage /></Suspense>} />
            <Route path="/marketing/buyers-map" element={<Suspense fallback={<div className="loading">Loading…</div>}>{mapPage.ready ? <mapPage.ready /> : <BuyerMapPage />}</Suspense>} />
            <Route path="/marketing/google-tests" element={<Suspense fallback={<div className="loading">Loading…</div>}><GoogleTestsPage /></Suspense>} />
            <Route path="/marketing/google-tests/:id" element={<Suspense fallback={<div className="loading">Loading…</div>}><GoogleTestPage /></Suspense>} />
            <Route path="/content" element={<Suspense fallback={<div className="loading">Loading…</div>}><ContentPage /></Suspense>} />
            <Route path="/content/:id" element={<Suspense fallback={<div className="loading">Loading…</div>}><ContentPostPage /></Suspense>} />
            <Route path="/errors" element={<Suspense fallback={<div className="loading">Loading…</div>}><ErrorLogPage /></Suspense>} />
            <Route path="/money" element={<Suspense fallback={<div className="loading">Loading…</div>}><MoneyPage /></Suspense>} />
            <Route path="/accounts" element={<Suspense fallback={<div className="loading">Loading…</div>}><AccountsPage /></Suspense>} />
            <Route path="*" element={<Navigate to={START()} replace />} />
          </Routes>
        </main>
      </div>
      <LeadDrawer />
    </ToastProvider>
  );
}
