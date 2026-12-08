import React, { useId, useState } from 'react';

/* Hand-drawn SVG charts for the operations dashboard.
   No chart dependency: the shapes come straight from the API rows. */

export const SERIES_COLORS = {
  flame: '#ff5a1f',
  blue: '#2563eb',
  slate: '#9aa3b2',
  green: '#159a4a',
  amber: '#d99b00',
  red: '#df2049',
  violet: '#7c5cff',
};

// Catmull-Rom through the points, emitted as cubic beziers: a calm curve that still
// passes through every real value instead of inventing peaks. Handles are clamped to
// their own segment's range, so a flat run meeting a spike cannot bulge below zero
// (or above the peak) the way an unclamped spline does.
function smoothPath(points) {
  if (!points.length) return '';
  if (points.length === 1) return `M${points[0][0]} ${points[0][1]}`;
  let path = `M${points[0][0].toFixed(2)} ${points[0][1].toFixed(2)}`;
  for (let i = 0; i < points.length - 1; i += 1) {
    const p0 = points[i - 1] ?? points[i];
    const p1 = points[i];
    const p2 = points[i + 1];
    const p3 = points[i + 2] ?? p2;
    const low = Math.min(p1[1], p2[1]);
    const high = Math.max(p1[1], p2[1]);
    const clamp = (value) => Math.min(high, Math.max(low, value));
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = clamp(p1[1] + (p2[1] - p0[1]) / 6);
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = clamp(p2[1] - (p3[1] - p1[1]) / 6);
    path += ` C${c1x.toFixed(2)} ${c1y.toFixed(2)}, ${c2x.toFixed(2)} ${c2y.toFixed(2)},`
      + ` ${p2[0].toFixed(2)} ${p2[1].toFixed(2)}`;
  }
  return path;
}

export function AreaChart({
  labels = [],
  series = [],
  height = 300,
  formatLeft = (value) => String(Math.round(value)),
  formatRight = (value) => String(Math.round(value)),
  ariaLabel = 'Trend chart',
}) {
  const gradientId = useId().replace(/:/g, '');
  const [hover, setHover] = useState(null);
  const W = 960;
  const H = height;
  const pad = { t: 16, r: 52, b: 26, l: 54 };
  const plotW = W - pad.l - pad.r;
  const plotH = H - pad.t - pad.b;
  const visible = series.filter((entry) => !entry.hidden && entry.values?.length);
  const sides = [...new Set(visible.map((entry) => entry.axis || entry.key))];

  const maxima = {};
  const flatSides = new Set();
  for (const entry of visible) {
    const side = entry.axis || entry.key;
    maxima[side] = Math.max(maxima[side] ?? 0, ...entry.values.map((value) => Number(value) || 0));
  }
  for (const [side, value] of Object.entries(maxima)) {
    if (value > 0) maxima[side] = value;
    else { maxima[side] = 1; flatSides.add(side); }
  }
  const allFlat = visible.length > 0 && flatSides.size === sides.length;

  if (!visible.length || labels.length < 2) {
    return <div className="dash-chart-empty">Not enough history to draw a trend yet.</div>;
  }

  const x = (index) => pad.l + (index / (labels.length - 1)) * plotW;
  const y = (value, side) => pad.t + plotH - ((Number(value) || 0) / (maxima[side] || 1)) * plotH;
  const leftSide = sides[0];
  const rightSide = sides[1] ?? null;
  // Axis ticks read the series' unit formatter; the tooltip keeps the exact-value formatter.
  const formatterFor = (side) => visible.find((entry) => (entry.axis || entry.key) === side)?.axisFormat
    ?? (side === 'right' ? formatRight : formatLeft);
  const ticks = [1, 0.75, 0.5, 0.25, 0];
  // Short windows label days; long windows label month boundaries, like the reference chart.
  const monthOf = (label) => String(label).slice(-3);
  const monthTicks = labels.reduce((found, label, index) => {
    if (index === 0 || monthOf(label) !== monthOf(labels[index - 1])) found.push(index);
    return found;
  }, []);
  const evenTicks = labels.map((_, index) => index)
    .filter((index) => index % Math.max(1, Math.ceil(labels.length / 6)) === 0 || index === labels.length - 1);
  const shownTicks = labels.length > 45 && monthTicks.length > 1 ? monthTicks : evenTicks;

  const hoverPoint = hover === null ? null : {
    index: hover,
    left: (x(hover) / W) * 100,
    entries: visible.map((entry) => ({
      ...entry,
      raw: entry.values[hover],
      top: (y(entry.values[hover], entry.axis || entry.key) / H) * 100,
    })),
  };

  return (
    <div className="dash-chart" style={{ '--dash-chart-h': `${H}px` }}>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={ariaLabel}
        onMouseLeave={() => setHover(null)}>
        <defs>
          {visible.map((entry) => (
            <linearGradient key={entry.key} id={`${gradientId}-${entry.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={entry.color} stopOpacity="0.1" />
              <stop offset="100%" stopColor={entry.color} stopOpacity="0" />
            </linearGradient>
          ))}
        </defs>

        {ticks.map((tick) => (
          <line key={tick} className="dash-gridline" x1={pad.l} x2={W - pad.r}
            y1={pad.t + tick * plotH} y2={pad.t + tick * plotH} />
        ))}
        {/* A window with no activity scales to an empty axis: label only the
            zero line instead of repeating "$0" up the whole side. */}
        {ticks.map((tick) => (!flatSides.has(leftSide) || tick === 0) && (
          <text key={`l${tick}`} className="dash-axis dash-axis-left" x={pad.l - 10}
            y={pad.t + (1 - tick) * plotH + 3.5} textAnchor="end">
            {formatterFor(leftSide)((maxima[leftSide] || 1) * tick)}
          </text>
        ))}
        {rightSide && ticks.map((tick) => (!flatSides.has(rightSide) || tick === 0) && (
          <text key={`r${tick}`} className="dash-axis dash-axis-right" x={W - pad.r + 10}
            y={pad.t + (1 - tick) * plotH + 3.5} textAnchor="start">
            {formatterFor(rightSide)((maxima[rightSide] || 1) * tick)}
          </text>
        ))}

        {allFlat && (
          <text className="dash-flat-note" x={pad.l + plotW / 2} y={pad.t + plotH / 2 - 8}
            textAnchor="middle">No activity in this window</text>
        )}

        {/* Draw in reverse so the primary series paints on top where lines overlap
            (a single active day spikes every series to its own maximum at once).
            Only the primary series carries the area fill, like the reference. */}
        {[...visible].reverse().map((entry) => {
          const side = entry.axis || entry.key;
          const points = entry.values.map((value, index) => [x(index), y(value, side)]);
          const line = smoothPath(points);
          const area = `${line} L${x(labels.length - 1).toFixed(2)} ${(pad.t + plotH).toFixed(2)}`
            + ` L${x(0).toFixed(2)} ${(pad.t + plotH).toFixed(2)} Z`;
          const isPrimary = entry === visible[0];
          return (
            <g key={entry.key}>
              {isPrimary && <path d={area} fill={`url(#${gradientId}-${entry.key})`} />}
              <path className="dash-series" d={line} stroke={entry.color} />
            </g>
          );
        })}

        {hoverPoint && (
          <g className="dash-guide">
            <line x1={x(hoverPoint.index)} x2={x(hoverPoint.index)} y1={pad.t} y2={pad.t + plotH} />
            {hoverPoint.entries.map((entry) => (
              <circle key={entry.key} cx={x(hoverPoint.index)}
                cy={y(entry.raw, entry.axis || entry.key)} r="3.4" fill="#fff" stroke={entry.color} strokeWidth="2" />
            ))}
          </g>
        )}

        {shownTicks.map((index) => (
          <text key={`x${index}`} className="dash-axis dash-axis-x"
            x={x(index)} y={H - 6} textAnchor={index === 0 ? 'start' : index === labels.length - 1 ? 'end' : 'middle'}>
            {labels[index]}
          </text>
        ))}

        {labels.map((_, index) => {
          const half = plotW / Math.max(1, labels.length - 1) / 2;
          return (
            <rect key={`hit${index}`} className="dash-hit" x={x(index) - half} y={pad.t}
              width={half * 2} height={plotH} onMouseEnter={() => setHover(index)}
              onMouseMove={() => setHover(index)} />
          );
        })}
      </svg>

      {hoverPoint && (
        <div className="dash-tip" style={{ left: `${Math.min(86, Math.max(14, hoverPoint.left))}%` }}>
          <div className="dash-tip-title">{labels[hoverPoint.index]}</div>
          {hoverPoint.entries.map((entry) => (
            <div key={entry.key} className="dash-tip-row">
              <i style={{ background: entry.color }} />
              <span>{entry.name}</span>
              <b>{entry.format ? entry.format(entry.raw) : entry.raw}</b>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function ChartLegend({ series = [], onToggle }) {
  return (
    <div className="dash-legend">
      {series.map((entry) => (
        <button key={entry.key} type="button"
          className={`dash-legend-item${entry.hidden ? ' off' : ''}`}
          aria-pressed={!entry.hidden}
          onClick={() => onToggle?.(entry.key)}>
          <i style={{ background: entry.color }} />
          {entry.name}
        </button>
      ))}
    </div>
  );
}

export function Donut({ slices = [], size = 108, thickness = 13, centerLabel, centerValue }) {
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;
  const total = slices.reduce((sum, slice) => sum + (Number(slice.value) || 0), 0);
  let offset = 0;
  return (
    <div className="dash-donut" style={{ width: size, height: size }}>
      <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={centerLabel || 'Share chart'}>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="#f1f1f4" strokeWidth={thickness} />
        {total > 0 && slices.map((slice) => {
          const fraction = (Number(slice.value) || 0) / total;
          const length = circumference * fraction;
          const element = (
            <circle key={slice.key} cx={size / 2} cy={size / 2} r={radius} fill="none"
              stroke={slice.color} strokeWidth={thickness} strokeLinecap="butt"
              strokeDasharray={`${length} ${circumference - length}`}
              strokeDashoffset={-offset} transform={`rotate(-90 ${size / 2} ${size / 2})`}>
              <title>{`${slice.name}: ${Math.round(fraction * 100)}%`}</title>
            </circle>
          );
          offset += length;
          return element;
        })}
      </svg>
      {(centerValue || centerLabel) && (
        <div className="dash-donut-center">
          <b>{centerValue}</b>
          <span>{centerLabel}</span>
        </div>
      )}
    </div>
  );
}

export function Ring({ value = 0, size = 56, thickness = 6, color = SERIES_COLORS.flame, label }) {
  const pct = Math.min(100, Math.max(0, Number(value) || 0));
  const radius = (size - thickness) / 2;
  const circumference = 2 * Math.PI * radius;
  const length = (pct / 100) * circumference;
  return (
    <div className="dash-ring" style={{ width: size, height: size }}>
      <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label || `${Math.round(pct)} percent`}>
        <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke="#f1f1f4" strokeWidth={thickness} />
        {pct > 0 && <circle cx={size / 2} cy={size / 2} r={radius} fill="none" stroke={color} strokeWidth={thickness}
          strokeLinecap="round" strokeDasharray={`${length} ${circumference - length}`}
          transform={`rotate(-90 ${size / 2} ${size / 2})`} />}
      </svg>
      <span>{Math.round(pct)}%</span>
    </div>
  );
}

export function MiniBars({ items = [], height = 64 }) {
  const max = Math.max(0, ...items.map((item) => Number(item.value) || 0));
  return (
    <div className="dash-minibars">
      {items.map((item) => (
        <div key={item.key ?? item.label} className="dash-minibar" title={`${item.label}: ${item.title ?? item.value}`}>
          <span className="track" style={{ height }}>
            <i style={{ height: `${max > 0 ? Math.max(6, ((Number(item.value) || 0) / max) * 100) : 6}%` }} />
          </span>
          <span className="dash-minibar-label">{item.label}</span>
        </div>
      ))}
    </div>
  );
}

export function Sparkline({ values = [], color = SERIES_COLORS.flame, width = 104, height = 30, className = '' }) {
  if (!values.length) return null;
  const max = Math.max(...values, 1);
  const min = Math.min(...values, 0);
  const span = max - min || 1;
  const x = (index) => (values.length === 1 ? width / 2 : (index / (values.length - 1)) * width);
  const y = (value) => height - 3 - ((value - min) / span) * (height - 6);
  const points = values.map((value, index) => [x(index), y(value)]);
  const line = smoothPath(points);
  const area = `${line} L${width} ${height} L0 ${height} Z`;
  return (
    <svg className={`dash-spark ${className}`.trim()} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none"
      role="img" aria-label="Window trend">
      <path d={area} fill={color} fillOpacity="0.1" />
      <path d={line} fill="none" stroke={color} strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
