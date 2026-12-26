import { Link } from 'react-router-dom';
import { ChevronRight } from 'lucide-react';
import { useHomeStats } from '../api.ts';
import { MorningSummaryCard } from '../components/BusinessCards.tsx';
import { NAV } from '../nav.ts';

/** Phone home screen: what needs attention today, then every section as a big tap target. */
export function HomePage() {
  const { data: s } = useHomeStats();
  const today = new Intl.DateTimeFormat('en-IN', { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date());

  const tiles = [
    { to: '/orders', label: 'To ship', value: s?.orders_new, sub: s?.orders_payment_pending ? `${s.orders_payment_pending} awaiting payment` : 'New orders', alert: false },
    { to: '/orders', label: 'On the way', value: s?.orders_shipped, sub: s?.orders_exceptions ? `${s.orders_exceptions} with delivery problems` : 'Shipped orders', alert: !!s?.orders_exceptions },
    { to: '/inventory', label: 'Stock alerts', value: s?.inventory_alerts, sub: 'Low, out or expiring', alert: !!s?.inventory_alerts },
    { to: '/production', label: 'Batches running', value: s?.batches_open, sub: 'Not yet packed', alert: false },
  ];

  const sectionBadge: Record<string, number | undefined> = {
    '/orders': s?.orders_new,
    '/inventory': s?.inventory_alerts,
    '/production': s?.batches_open,
    '/leads': s?.leads_new_week,
    '/whatsapp': s?.wa_unread,
  };

  return (
    <div className="home">
      <div className="page-header">
        <div>
          <h1>{today}</h1>
          <p className="muted">Orders, stock and batches that need you</p>
        </div>
      </div>

      <div className="home-tiles">
        {tiles.map((t) => (
          <Link key={t.label} to={t.to} className={`home-tile${t.alert ? ' alert' : ''}`}>
            <span className="home-tile-value num">{t.value ?? '–'}</span>
            <span className="home-tile-label">{t.label}</span>
            <span className="home-tile-sub">{t.sub}</span>
          </Link>
        ))}
      </div>

      <MorningSummaryCard />

      {NAV.reduce<{ group: string; items: typeof NAV }[]>((acc, n) => {
        const g = n.group ?? acc[acc.length - 1]?.group ?? 'Sales';
        if (acc[acc.length - 1]?.group !== g) acc.push({ group: g, items: [] });
        acc[acc.length - 1].items.push(n);
        return acc;
      }, []).map(({ group, items }) => (
        <section key={group} className="home-section">
          <h2 className="home-section-title">{group}</h2>
          <div className="home-menu">
            {items.map(({ to, label, icon: Icon, hint }) => (
              <Link key={to} to={to} className="home-menu-item">
                <span className="home-menu-icon"><Icon aria-hidden /></span>
                <span className="home-menu-text">
                  <span className="home-menu-label">{label}</span>
                  <span className="home-menu-hint">{hint}</span>
                </span>
                {!!sectionBadge[to] && <span className="home-menu-count num">{sectionBadge[to]}</span>}
                <ChevronRight className="home-menu-chevron" aria-hidden />
              </Link>
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}
