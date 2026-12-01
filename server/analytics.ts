import type { Db } from './db.ts';
import type { Analytics, Lead, Source, Stage } from '../shared/domain.ts';
import { OPEN_STAGES, SOURCES, STAGES, STAGE_PROBABILITY } from '../shared/domain.ts';

const DAY_MS = 86_400_000;

const monthKey = (iso: string) => iso.slice(0, 7); // YYYY-MM
const rate = (won: number, lost: number) => (won + lost > 0 ? won / (won + lost) : null);

export function computeAnalytics(db: Db, today = new Date()): Analytics {
  const leads = db.prepare('SELECT * FROM leads').all() as unknown as Lead[];

  const isOpen = (l: Lead) => OPEN_STAGES.includes(l.stage);
  const won = leads.filter((l) => l.stage === 'won');
  const lost = leads.filter((l) => l.stage === 'lost');
  const open = leads.filter(isOpen);

  const wonRevenue = won.reduce((s, l) => s + l.value, 0);
  const closeDurations = won
    .filter((l) => l.closed_at)
    .map((l) => (Date.parse(l.closed_at!) - Date.parse(l.created_at)) / DAY_MS);

  const ageDays = (iso: string) => (today.getTime() - Date.parse(iso)) / DAY_MS;

  // Last 12 calendar months, oldest first.
  const months: string[] = [];
  for (let i = 11; i >= 0; i--) {
    months.push(monthKey(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - i, 1)).toISOString()));
  }
  const monthly = months.map((month) => {
    const wonInMonth = won.filter((l) => l.closed_at && monthKey(l.closed_at) === month);
    return {
      month,
      newLeads: leads.filter((l) => monthKey(l.created_at) === month).length,
      wonCount: wonInMonth.length,
      wonValue: wonInMonth.reduce((s, l) => s + l.value, 0),
    };
  });

  const byStage = STAGES.map((stage: Stage) => {
    const inStage = leads.filter((l) => l.stage === stage);
    return { stage, count: inStage.length, value: inStage.reduce((s, l) => s + l.value, 0) };
  });

  const bySource = SOURCES.map((source: Source) => {
    const inSource = leads.filter((l) => l.source === source);
    const w = inSource.filter((l) => l.stage === 'won');
    const lo = inSource.filter((l) => l.stage === 'lost');
    return {
      source,
      leads: inSource.length,
      won: w.length,
      wonValue: w.reduce((s, l) => s + l.value, 0),
      winRate: rate(w.length, lo.length),
    };
  });

  const ownerNames = [...new Set(leads.map((l) => l.owner))].sort();
  const owners = ownerNames
    .map((owner) => {
      const mine = leads.filter((l) => l.owner === owner);
      const w = mine.filter((l) => l.stage === 'won');
      const lo = mine.filter((l) => l.stage === 'lost');
      const op = mine.filter(isOpen);
      return {
        owner,
        leads: mine.length,
        open: op.length,
        openValue: op.reduce((s, l) => s + l.value, 0),
        won: w.length,
        wonValue: w.reduce((s, l) => s + l.value, 0),
        winRate: rate(w.length, lo.length),
      };
    })
    .sort((a, b) => b.wonValue - a.wonValue);

  const recentActivity = db
    .prepare(
      `SELECT a.*, l.first_name || ' ' || l.last_name AS lead_name, l.company
       FROM activities a JOIN leads l ON l.id = a.lead_id
       ORDER BY a.created_at DESC, a.id DESC LIMIT 12`,
    )
    .all() as unknown as Analytics['recentActivity'];

  return {
    totals: {
      leads: leads.length,
      openLeads: open.length,
      openPipelineValue: open.reduce((s, l) => s + l.value, 0),
      weightedPipelineValue: open.reduce((s, l) => s + l.value * STAGE_PROBABILITY[l.stage], 0),
      wonCount: won.length,
      lostCount: lost.length,
      wonRevenue,
      winRate: rate(won.length, lost.length),
      avgDealSize: won.length ? wonRevenue / won.length : null,
      avgDaysToClose: closeDurations.length
        ? closeDurations.reduce((s, d) => s + d, 0) / closeDurations.length
        : null,
      newLast30Days: leads.filter((l) => ageDays(l.created_at) < 30).length,
      newPrior30Days: leads.filter((l) => ageDays(l.created_at) >= 30 && ageDays(l.created_at) < 60).length,
    },
    byStage,
    bySource,
    monthly,
    owners,
    recentActivity,
  };
}
