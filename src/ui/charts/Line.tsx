import { useId, useState } from 'react';
import { useWidth } from '../parts.js';
import { showTip } from './Tip.js';

export type Point = { label: string; at: string; value: number | null };
export type Mark = { at: string; name: string };

/** Верх шкалы: 1, 2 или 5 на степень десяти. */
function top(max: number): number {
  if (max <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(max));
  return [1, 2, 5, 10].map((n) => n * power).find((n) => n >= max)!;
}

type Props = {
  points: Point[];
  format: (value: number) => string;
  label: string;
  marks?: Mark[];
  /** Последний отрезок ещё не закончен: рисуется пунктиром. */
  unfinished?: boolean;
  height?: number;
};

export function Line({ points, format, label, marks = [], unfinished, height = 180 }: Props) {
  const gradId = useId();
  const [ref, width] = useWidth();
  const [active, setActive] = useState<number | null>(null);
  const max = top(Math.max(...points.map((p) => p.value ?? 0)));
  const left = 12 + format(max).length * 7;
  const right = 14 + format(max).length * 7;
  const [up, down] = [22, 24];
  const last = points.length - 1;
  const baseY = height - down;
  const x = (i: number) => left + (last > 0 ? ((width - left - right) * i) / last : 0);
  const y = (v: number) => up + (height - up - down) * (1 - v / max);

  const path = (from: number, to: number) => {
    let pen = false;
    let d = '';
    for (let i = from; i <= to; i++) {
      const value = points[i]!.value;
      if (value === null) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${x(i)} ${y(value)}`;
      pen = true;
    }
    return d;
  };
  const area = (from: number, to: number) => {
    let d = '';
    let start = -1;
    let prev = -1;
    const close = () => {
      if (start >= 0 && prev > start) d += `L${x(prev)} ${baseY}L${x(start)} ${baseY}Z`;
      start = -1;
      prev = -1;
    };
    for (let i = from; i <= to; i++) {
      const value = points[i]!.value;
      if (value === null) {
        close();
        continue;
      }
      if (start < 0) {
        start = i;
        d += `M${x(i)} ${y(value)}`;
      } else {
        d += `L${x(i)} ${y(value)}`;
      }
      prev = i;
    }
    close();
    return d;
  };
  const place = (at: string) => {
    const time = Date.parse(at);
    const i = points.findIndex((p) => Date.parse(p.at) > time);
    if (i > 0) return i - 0.5;
    // релиз внутри последнего отрезка
    const step = last > 0 ? Date.parse(points[last]!.at) - Date.parse(points[last - 1]!.at) : 0;
    const passed = time - Date.parse(points[last]!.at);
    return i < 0 && passed >= 0 && passed < step ? last : null;
  };
  const end = points[last]?.value ?? null;
  const activeValue = active !== null ? (points[active]?.value ?? null) : null;
  const mid = points.length >= 5 ? Math.floor(last / 2) : null;

  return (
    <div className="plot" ref={ref}>
      {width > 0 && (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          height={height}
          role="img"
          aria-label={label}
          onPointerMove={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            const i = Math.round(((e.clientX - box.left - left) / (width - left - right)) * last);
            const at = Math.max(0, Math.min(last, i || 0));
            const point = points[at]!;
            setActive(at);
            showTip({ x: e.clientX, y: e.clientY, value: point.value === null ? '–' : format(point.value), label: point.label });
          }}
          onPointerLeave={() => {
            setActive(null);
            showTip(null);
          }}
        >
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="var(--acc)" stopOpacity="0.2" />
              <stop offset="100%" stopColor="var(--acc)" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[0, max / 2, max].map((v) => (
            <g key={v}>
              <line x1={left} x2={width - right} y1={y(v)} y2={y(v)} stroke="var(--line)" />
              {(Number.isInteger(v) || max < 2) && (
                <text x={left - 7} y={y(v) + 4} textAnchor="end">
                  {format(v)}
                </text>
              )}
            </g>
          ))}
          {marks.map((mark, n) => {
            const i = place(mark.at);
            if (i === null) return null;
            const atRight = x(i) > width / 2;
            // длинное название не должно вылезать за график
            const fits = Math.floor(((atRight ? x(i) - left : width - right - x(i)) - 7) / 6.6);
            const name = mark.name.length > fits ? `${mark.name.slice(0, Math.max(0, fits - 1))}…` : mark.name;
            return (
              <g key={n}>
                <line x1={x(i)} x2={x(i)} y1={6} y2={baseY} stroke="var(--mut)" strokeWidth={1.5} strokeDasharray="6 4" />
                <text x={x(i) + (atRight ? -7 : 7)} y={12} textAnchor={atRight ? 'end' : 'start'}>
                  {name}
                </text>
              </g>
            );
          })}
          <path d={area(0, last)} fill={`url(#${gradId})`} />
          <path d={path(0, unfinished ? last - 1 : last)} className="stroke" />
          {unfinished && last > 0 && <path d={path(last - 1, last)} className="stroke" strokeDasharray="3 4" />}
          {end !== null && (
            <>
              <circle cx={x(last)} cy={y(end)} r={4.5} fill="var(--acc)" stroke="var(--sf)" strokeWidth={2} />
              <text x={x(last) + 9} y={y(end) + 4} className="k">
                {format(end)}
              </text>
            </>
          )}
          <text x={left} y={height - 5}>
            {points[0]?.label}
          </text>
          {mid !== null && (
            <text x={x(mid)} y={height - 5} textAnchor="middle">
              {points[mid]!.label}
            </text>
          )}
          {last > 0 && (
            <text x={width - right} y={height - 5} textAnchor="end">
              {points[last]!.label}
            </text>
          )}
          {active !== null && (
            <>
              <line x1={x(active)} x2={x(active)} y1={up} y2={baseY} stroke="var(--mut)" />
              {activeValue !== null && (
                <circle cx={x(active)} cy={y(activeValue)} r={4} fill="var(--acc)" stroke="var(--sf)" strokeWidth={2} />
              )}
            </>
          )}
        </svg>
      )}
    </div>
  );
}
