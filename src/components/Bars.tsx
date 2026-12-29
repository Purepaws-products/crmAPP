// Small charts for Insights: ranked bars, daily columns and a share bar. One hue for size, red only to
// pick out "you"; every value is written beside its mark.

export interface Bar {
  key: string;
  label: string;
  sub?: string;
  value: number;
  shown: string;
  /** The one to pick out. */
  you?: boolean;
  faded?: boolean;
  href?: string;
}

export function RankBars({ bars }: { bars: Bar[] }) {
  const top = Math.max(...bars.map((b) => b.value), 1);
  return (
    <ul className="rank-bars">
      {bars.map((b) => (
        <li key={b.key} className={`${b.you ? 'you' : ''} ${b.faded ? 'faded' : ''}`} title={`${b.label}: ${b.shown}`}>
          <span className="rank-label">
            {b.href ? (
              <a href={b.href} target="_blank" rel="noreferrer">
                {b.label}
              </a>
            ) : (
              b.label
            )}
            {b.sub && <span className="subtle">{b.sub}</span>}
          </span>
          <span className="rank-track">
            <span style={{ width: `${(b.value / top) * 100}%` }} />
          </span>
          <span className="num">{b.shown}</span>
        </li>
      ))}
    </ul>
  );
}

export function Columns({ label, data }: { label: string; data: { x: string; y: number }[] }) {
  const top = Math.max(...data.map((d) => d.y), 1);
  const total = data.reduce((s, d) => s + d.y, 0);
  return (
    <figure className="columns">
      <figcaption>
        {label} <strong className="num">{total}</strong>
      </figcaption>
      <div className="columns-plot" role="img" aria-label={`${label} by day, ${total} in all, most in a day ${top}`}>
        {data.map((d) => (
          <span key={d.x} title={`${d.x}: ${d.y}`}>
            <span style={{ height: `${(d.y / top) * 100}%` }} />
          </span>
        ))}
      </div>
      <div className="columns-axis subtle">
        <span>{data[0]?.x}</span>
        <span>{data[data.length - 1]?.x}</span>
      </div>
    </figure>
  );
}

export const Share = ({ value, of }: { value: number; of: number }) => (
  <span className="share" title={of ? `${Math.round((value / of) * 100)}% of the total` : undefined}>
    <span style={{ width: `${of ? (value / of) * 100 : 0}%` }} />
  </span>
);
