import { hint } from './Tip.js';

export type Bar = { name: string; value: number; text: string; note?: string };

export function Bars({ rows }: { rows: Bar[] }) {
  const max = Math.max(...rows.map((row) => row.value), 0) || 1;
  return (
    <div className="hb">
      {rows.map((row, i) => (
        <div className="hbr" key={i}>
          <span className="n" title={row.name}>
            {row.name}
          </span>
          <div className="tr" {...hint(row.text, row.note ?? row.name)}>
            <i style={{ width: `${(row.value / max) * 76}%` }} />
            <b>{row.text}</b>
          </div>
        </div>
      ))}
    </div>
  );
}
