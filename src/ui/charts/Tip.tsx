import { useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';

type Tip = { x: number; y: number; value: string; label: string } | null;
let current: Tip = null;
const listeners = new Set<() => void>();
export const showTip = (tip: Tip) => {
  current = tip;
  for (const notify of listeners) notify();
};

/** Подсказка по наведению и по фокусу с клавиатуры. */
export const hint = (value: string, label: string) => ({
  tabIndex: 0,
  onPointerMove: (e: React.PointerEvent) => showTip({ x: e.clientX, y: e.clientY, value, label }),
  onPointerLeave: () => showTip(null),
  onFocus: (e: React.FocusEvent) => {
    if (!e.currentTarget.matches(':focus-visible')) return;
    const box = e.currentTarget.getBoundingClientRect();
    showTip({ x: box.left + box.width / 2, y: box.top, value, label });
  },
  onBlur: () => showTip(null),
});

export function TipLayer() {
  const tip = useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => current,
  );
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!tip || !element) return;
    element.style.left = `${Math.max(8, Math.min(tip.x + 14, innerWidth - element.offsetWidth - 8))}px`;
    element.style.top = `${Math.max(8, tip.y - element.offsetHeight - 12)}px`;
  });
  return (
    tip &&
    // вне #root: его дети растянуты на всю высоту экрана
    createPortal(
      <div id="tip" ref={ref} role="status">
        <strong>{tip.value}</strong>
        {tip.label}
      </div>,
      document.body,
    )
  );
}
