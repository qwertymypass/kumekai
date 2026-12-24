import type { FunnelStep } from '../../server/query/types.js';
import { formatCount, formatRate, rateText } from '../format.js';
import { useWidth } from '../parts.js';
import { t } from '../strings.js';
import { hint } from './Tip.js';

/** Путь от шага к шагу: сколько прошло дальше и сколько ушло. */
export function Path({ steps, selected, onSelect }: { steps: FunnelStep[]; selected: number; onSelect(i: number): void }) {
  const [ref, width] = useWidth();
  const height = 250;
  const column = width / steps.length;
  const first = steps[0]!.count || 1;
  const size = (v: number) => (v === 0 ? 0 : Math.max(3, (v / first) * 160));
  return (
    <div className="plot" ref={ref}>
      {width > 0 && (
        <svg viewBox={`0 0 ${width} ${height}`} height={height} role="img" aria-label={steps.map((s) => `${s.label} ${s.count}`).join(', ')}>
          {steps.map((step, i) => {
            const x = i * column;
            const bar = column * 0.36;
            const a = size(step.count);
            const next = steps[i + 1];
            const lost = next ? step.count - next.count : 0;
            const from = x + bar;
            const b = next ? size(next.count) : 0;
            const y0 = 8 + b + 2;
            const thick = Math.max(2, a - b - 2);
            const drop = y0 + thick + 26;
            const c = column;
            return (
              <g key={i}>
                {next && <rect x={from} y={8} width={c - bar} height={b} fill="var(--acc)" opacity={0.2} />}
                {lost > 0 && (
                  <>
                    <path
                      d={`M${from} ${y0}C${from + c * 0.2} ${y0} ${from + c * 0.32} ${y0 + 18} ${from + c * 0.32} ${drop}H${from + c * 0.06}C${from + c * 0.06} ${y0 + thick + 10} ${from + c * 0.05} ${y0 + thick} ${from} ${y0 + thick}Z`}
                      fill={i === selected ? 'var(--loss)' : 'var(--off)'}
                      opacity={i === selected ? 1 : 0.55}
                      style={{ cursor: 'pointer' }}
                      onClick={() => onSelect(i)}
                      {...hint(t.funnels.gone(formatCount(lost)), `${formatRate(lost / step.count)} после шага «${step.label}»`)}
                      tabIndex={-1}
                    />
                    <text x={from + c * 0.06} y={drop + 16} className={i === selected ? 'k' : undefined}>
                      {width < 620 ? `−${formatCount(lost)}` : t.funnels.gone(formatCount(lost))}
                    </text>
                  </>
                )}
                <rect x={x} y={8} width={bar} height={a} fill="var(--acc)" rx={Math.min(3, a / 2)} {...hint(formatCount(step.count), `${step.label}, ${rateText(step.fromStart)} от начала`)} tabIndex={-1} />
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}
