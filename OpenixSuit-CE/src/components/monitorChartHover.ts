interface Curve {
  label: string;
  values: number[];
}

const SNAP_RADIUS = 12;
const RELEASE_RADIUS = 16;

function distanceToCurve(
  values: number[], x: number, y: number, step: number, yOf: (value: number) => number,
) {
  // 从最近的采样段向两侧搜索；水平距离已经超过最佳距离时即可结束。
  const last = values.length - 1;
  const pivot = Math.min(last, Math.max(0, Math.round(x / step)));
  let best = Math.hypot(x - pivot * step, y - yOf(values[pivot]));
  function checkSegment(i: number) {
    const dx = x - i * step;
    const dy = y - yOf(values[i]);
    const rise = yOf(values[i + 1]) - yOf(values[i]);
    const fraction = Math.max(0, Math.min(1, (dx * step + dy * rise) / (step * step + rise * rise)));
    best = Math.min(best, Math.hypot(dx - fraction * step, dy - fraction * rise));
  }
  for (let i = pivot - 1; i >= 0 && x - (i + 1) * step <= best; i--) checkSegment(i);
  for (let i = pivot; i < last && i * step - x <= best; i++) checkSegment(i);
  return best;
}

export interface HoverPeak {
  time: number;
  curve: string;
}

export function selectMonitorSample(
  series: Curve[], times: number[], x: number, y: number, width: number,
  yOf: (value: number) => number, previous: HoverPeak | null,
): { index: number; peak: HoverPeak | null } | null {
  if (!times.length) return null;
  if (times.length === 1 || width <= 0) return { index: 0, peak: null };
  const step = width / (times.length - 1);
  const nearest = Math.max(0, Math.min(times.length - 1, Math.round(x / step)));
  const available = series.filter(s => s.values.length === times.length);
  let curve: Curve | undefined;
  let bestDistance = Infinity;
  for (const s of available) {
    const distance = distanceToCurve(s.values, x, y, step, yOf);
    // 两条曲线交叉时，轻微抖动应保留当前曲线。
    const score = distance - (s.label === previous?.curve ? 2 : 0);
    if (score < bestDistance) {
      bestDistance = score;
      curve = s;
    }
  }
  if (!curve) return { index: nearest, peak: null };

  const values = curve.values;
  const first = Math.max(0, Math.ceil((x - RELEASE_RADIUS) / step));
  const last = Math.min(times.length - 1, Math.floor((x + RELEASE_RADIUS) / step));
  let selected = -1;
  for (let i = first; i <= last; i++) {
    let end = i;
    while (end + 1 < values.length && values[end + 1] === values[i]) end++;
    let start = i;
    while (start > 0 && values[start - 1] === values[i]) start--;
    // 峰顶允许多个等高的采样点，平线和单边斜坡按指针位置读取。
    if (start > 0 && end + 1 < values.length &&
        values[start - 1] < values[i] && values[end + 1] < values[i]) {
      const candidate = Math.max(start, Math.min(end, nearest));
      if (previous?.curve === curve.label) {
        const previousIndex = times.indexOf(previous.time, start);
        if (previousIndex >= start && previousIndex <= end && Math.abs(previousIndex * step - x) <= RELEASE_RADIUS) {
          return { index: previousIndex, peak: previous };
        }
      }
      const distance = Math.abs(candidate * step - x);
      if (distance <= SNAP_RADIUS && (selected < 0 || values[candidate] > values[selected] ||
          (values[candidate] === values[selected] && distance < Math.abs(selected * step - x)))) {
        selected = candidate;
      }
    }
    i = end;
  }
  return selected < 0
    ? { index: nearest, peak: null }
    : { index: selected, peak: { time: times[selected], curve: curve.label } };
}
