import type { RetentionResult } from '../../server/query/types.js';
import { day, formatCount, rateText } from '../format.js';
import { t } from '../strings.js';
import { hint } from './Tip.js';

export function Heat({ result }: { result: RetentionResult }) {
  const unit = result.unit === 'week' ? 'нед.' : 'дн.';
  const head = (i: number) => (i === 0 ? t.retention.now : `${i} ${unit}`);
  const tz = result.period.tz;
  const rows = [
    ...result.cohorts.map((c) => ({ name: day(c.from, tz), size: formatCount(c.size), cells: c.cells })),
    { name: t.retention.all, size: '', cells: result.overall },
  ];
  return (
    <div className="wide">
      <table className="heat">
        <thead>
          <tr>
            <th>{t.retention.from}</th>
            <th>{t.retention.size}</th>
            {result.overall.map((_, i) => (
              <th key={i}>{head(i)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, r) => (
            <tr key={r} className={r === rows.length - 1 ? 'sum' : undefined}>
              <th scope="row">{row.name}</th>
              <td className="mut">{row.size}</td>
              {row.cells.map((cell, i) => {
                if (!cell || cell.value === null) return <td key={i} />;
                const share = cell.value * 100;
                return (
                  <td
                    key={i}
                    className={share > 60 ? 'cl hi' : 'cl'}
                    style={{ background: `color-mix(in oklab, var(--acc) ${12 + share * 0.88}%, var(--sf))` }}
                    {...hint(rateText(cell), `${row.name}, ${head(i).toLowerCase()}: ${formatCount(cell.num)} из ${formatCount(cell.den)}`)}
                  >
                    {rateText(cell)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
