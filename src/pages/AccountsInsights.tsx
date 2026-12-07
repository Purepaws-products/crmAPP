import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { useInsights } from '../accounts-api.ts';
import { fmtDate } from '../format.ts';

const r = (p: number) => `₹${Math.round(p / 100).toLocaleString('en-IN')}`;
const ch = (a: number, b: number) => (b ? `${a >= b ? '+' : ''}${Math.round(((a - b) / Math.abs(b)) * 100)}%` : '–');
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export function InsightsTab() {
  const i = useInsights().data;
  if (!i) return <div className="loading">Loading…</div>;
  const chart = i.trend.map((t) => ({ month: MON[Number(t.month.slice(5)) - 1], Income: Math.round(t.income / 100), Expenses: Math.round(t.expenses / 100) }));
  return (
    <>
      <div className="card" style={{ marginBottom: 16 }}>
        <div className="card-header"><h2>In short</h2><span className="muted">As on {fmtDate(i.as_of)}</span></div>
        <div className="card-body">{i.summary.map((s) => <p key={s} style={{ margin: '4px 0' }}>{s}</p>)}</div>
      </div>
      <div className="grid-2" style={{ marginBottom: 16 }}>
        <div className="card">
          <div className="card-header"><h2>This month</h2></div>
          <table className="table">
            <thead><tr><th /><th className="num">So far</th><th className="num">Last month</th><th className="num">Change</th><th className="num">Same month last year</th></tr></thead>
            <tbody>{i.comparisons.map((c) => <tr key={c.label}><td>{c.label}</td><td className="num">{r(c.current)}</td><td className="num">{r(c.previous)}</td><td className="num">{ch(c.current, c.previous)}</td><td className="num">{r(c.last_year)}</td></tr>)}</tbody>
          </table>
          <table className="table">
            <thead><tr><th>Financial year to date</th><th className="num">This year</th><th className="num">Same period last year</th><th className="num">Change</th></tr></thead>
            <tbody>{i.ytd.map((c) => <tr key={c.label}><td>{c.label}</td><td className="num">{r(c.current)}</td><td className="num">{r(c.previous)}</td><td className="num">{ch(c.current, c.previous)}</td></tr>)}</tbody>
          </table>
          <div className="card-body">
            <strong>Cash runway: </strong>
            {i.runway.months != null ? `${i.runway.months} months (cash ${r(i.runway.cash)}, burning ${r(i.runway.monthly_burn)} a month)` : `cash ${r(i.runway.cash)}; not burning cash over the last 3 months`}
          </div>
        </div>
        <div className="card">
          <div className="card-header"><h2>Income and expenses, 12 months</h2></div>
          <div style={{ height: 260, padding: 8 }}>
            <ResponsiveContainer>
              <BarChart data={chart}>
                <CartesianGrid vertical={false} stroke="rgb(23 23 23 / 6%)" />
                <XAxis dataKey="month" tick={{ fontSize: 12, fill: '#737373' }} />
                <YAxis tick={{ fontSize: 12, fill: '#737373' }} tickFormatter={(v: number) => `${Math.round(v / 1000)}k`} />
                <Tooltip formatter={(v) => `₹${Number(v).toLocaleString('en-IN')}`} />
                <Legend />
                <Bar dataKey="Income" fill="#b9121b" />
                <Bar dataKey="Expenses" fill="#3f3f3f" />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>
      <div className="grid-2" style={{ marginBottom: 16 }}>
        <List title="Top costs, last 90 days" head={['Category', 'Amount', 'vs 90 days before']} rows={i.top_categories.map((c) => [c.name, r(c.amount), c.change == null ? 'new' : `${c.change >= 0 ? '+' : ''}${c.change}%`])} />
        <List title="Top vendors, last 90 days" head={['Vendor', 'Amount', 'Payments']} rows={i.top_vendors.map((v) => [v.name, r(v.amount), String(v.count)])} />
      </div>
      <div className="grid-2">
        <List title="Recurring payments" head={['To', 'About', 'Every', 'Next expected']} rows={i.recurring.map((x) => [x.name, r(x.amount), `${x.every_days} days`, fmtDate(x.next)])} empty="None found yet. Recurring payments show up after 3 or more on the statement." />
        <div>
          <List title="Unusual payments" head={['Date', 'What', 'Amount', 'Why']} rows={i.anomalies.map((a) => [fmtDate(a.date), a.name, r(a.amount), a.reason])} empty="Nothing unusual." />
          <List title="Possible duplicates" head={['To', 'Amount', 'Dates']} rows={i.duplicates.map((d) => [d.name, r(d.amount), d.dates.map(fmtDate).join(', ')])} empty="No duplicates found." />
        </div>
      </div>
    </>
  );
}

function List({ title, head, rows, empty = 'Nothing yet.' }: { title: string; head: string[]; rows: string[][]; empty?: string }) {
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <div className="card-header"><h2>{title}</h2></div>
      {!rows.length ? <div className="card-body muted">{empty}</div> : (
        <table className="table">
          <thead><tr>{head.map((h, k) => <th key={h} className={k ? 'num' : undefined}>{h}</th>)}</tr></thead>
          <tbody>{rows.map((row, k) => <tr key={k}>{row.map((c, j) => <td key={j} className={j ? 'num' : undefined}>{c}</td>)}</tr>)}</tbody>
        </table>
      )}
    </div>
  );
}
