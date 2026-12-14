// WHO Child Growth Standards (0-60m) & WHO 2007 Reference (61-72m) for Boys.
// Pure zero-dependency inline SVG chart & percentile estimator.

export const WHO_BOYS_HEIGHT = [
  { m: 0, p15: 47.9, p50: 49.9, p85: 51.8 },
  { m: 3, p15: 59.4, p50: 61.4, p85: 63.5 },
  { m: 6, p15: 65.4, p50: 67.6, p85: 69.8 },
  { m: 9, p15: 69.6, p50: 72.0, p85: 74.3 },
  { m: 12, p15: 73.3, p50: 75.7, p85: 78.2 },
  { m: 18, p15: 79.6, p50: 82.3, p85: 85.1 },
  { m: 24, p15: 84.6, p50: 87.8, p85: 91.0 },
  { m: 30, p15: 88.5, p50: 91.9, p85: 95.3 },
  { m: 36, p15: 92.2, p50: 96.1, p85: 99.9 },
  { m: 42, p15: 95.8, p50: 99.9, p85: 104.0 },
  { m: 48, p15: 99.1, p50: 103.3, p85: 107.6 },
  { m: 54, p15: 102.2, p50: 106.7, p85: 111.2 },
  { m: 60, p15: 105.2, p50: 110.0, p85: 114.8 },
  { m: 66, p15: 108.1, p50: 113.0, p85: 118.0 },
  { m: 72, p15: 110.9, p50: 116.0, p85: 121.1 },
];

export const WHO_BOYS_WEIGHT = [
  { m: 0, p15: 2.9, p50: 3.3, p85: 3.9 },
  { m: 3, p15: 5.6, p50: 6.4, p85: 7.2 },
  { m: 6, p15: 7.1, p50: 7.9, p85: 8.9 },
  { m: 9, p15: 8.0, p50: 8.9, p85: 10.0 },
  { m: 12, p15: 8.6, p50: 9.6, p85: 10.8 },
  { m: 18, p15: 9.8, p50: 10.9, p85: 12.3 },
  { m: 24, p15: 10.8, p50: 12.2, p85: 13.7 },
  { m: 30, p15: 11.8, p50: 13.3, p85: 15.0 },
  { m: 36, p15: 12.7, p50: 14.3, p85: 16.3 },
  { m: 42, p15: 13.5, p50: 15.3, p85: 17.5 },
  { m: 48, p15: 14.4, p50: 16.3, p85: 18.7 },
  { m: 54, p15: 15.2, p50: 17.3, p85: 19.9 },
  { m: 60, p15: 16.0, p50: 18.3, p85: 21.1 },
  { m: 66, p15: 16.9, p50: 19.4, p85: 22.4 },
  { m: 72, p15: 17.7, p50: 20.5, p85: 23.8 },
];

export function ageInMonths(birthdayIso, targetIso) {
  if (!birthdayIso || !targetIso) return null;
  const b = new Date(`${birthdayIso}T00:00:00`);
  const t = new Date(`${targetIso}T00:00:00`);
  if (Number.isNaN(b.getTime()) || Number.isNaN(t.getTime())) return null;
  const diffDays = (t.getTime() - b.getTime()) / 86400000;
  return Math.max(0, Math.round((diffDays / 30.4375) * 10) / 10);
}

export function interpolateWho(table, months) {
  if (months == null || months < 0 || months > table[table.length - 1].m) return null;
  for (let i = 0; i < table.length; i += 1) {
    if (table[i].m === months) return { ...table[i] };
    if (i < table.length - 1 && months > table[i].m && months < table[i + 1].m) {
      const a = table[i];
      const b = table[i + 1];
      const ratio = (months - a.m) / (b.m - a.m);
      return {
        m: months,
        p15: a.p15 + (b.p15 - a.p15) * ratio,
        p50: a.p50 + (b.p50 - a.p50) * ratio,
        p85: a.p85 + (b.p85 - a.p85) * ratio,
      };
    }
  }
  return null;
}

export function describePercentile(metric, months, value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0 || months == null) return '';
  const table = metric === 'weight' ? WHO_BOYS_WEIGHT : WHO_BOYS_HEIGHT;
  const ref = interpolateWho(table, months);
  if (!ref) return '超出 0–6 岁 WHO 曲线范围';
  if (num > ref.p85) return `高于 WHO P85（${ref.p85.toFixed(1)}）`;
  if (num >= ref.p50) return `WHO P50–P85（中位 ${ref.p50.toFixed(1)}）`;
  if (num >= ref.p15) return `WHO P15–P50（中位 ${ref.p50.toFixed(1)}）`;
  return `低于 WHO P15（${ref.p15.toFixed(1)}）`;
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderGrowthChartSvg({ metric = 'height', birthday = '', measurements = [] }) {
  const isWeight = metric === 'weight';
  const table = isWeight ? WHO_BOYS_WEIGHT : WHO_BOYS_HEIGHT;
  const unit = isWeight ? 'kg' : 'cm';

  const points = measurements
    .map((row) => {
      const m = ageInMonths(birthday, row.date);
      const raw = isWeight ? row.weightKg : row.heightCm;
      if (m == null || raw == null || raw === '') return null;
      const v = Number(raw);
      if (!Number.isFinite(v) || v <= 0) return null;
      const displayVal = isWeight ? Number(v.toFixed(2)) : Number(v.toFixed(1));
      return { m, v: displayVal, date: row.date, note: row.note || '' };
    })
    .filter(Boolean)
    .sort((a, b) => a.m - b.m);

  const minMonth = 0;
  const maxMonth = 72;
  const minVal = isWeight ? 2 : 45;
  const maxVal = isWeight ? 26 : 126;

  const width = 680;
  const height = 280;
  const pad = { top: 20, right: 24, bottom: 38, left: 48 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const sx = (m) => pad.left + (Math.min(maxMonth, Math.max(minMonth, m)) - minMonth) / (maxMonth - minMonth) * plotW;
  const sy = (v) => pad.top + (1 - (Math.min(maxVal, Math.max(minVal, v)) - minVal) / (maxVal - minVal)) * plotH;

  const toPath = (arr, fnX, fnY) =>
    arr.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${fnX(pt).toFixed(1)},${fnY(pt).toFixed(1)}`).join(' ');

  // P15 - P85 shaded reference band
  const upperCoords = table.map((r) => `${sx(r.m).toFixed(1)},${sy(r.p85).toFixed(1)}`);
  const lowerCoords = [...table].reverse().map((r) => `${sx(r.m).toFixed(1)},${sy(r.p15).toFixed(1)}`);
  const bandPath = `M${upperCoords.join(' L')} L${lowerCoords.join(' L')} Z`;
  const p85Path = toPath(table, (r) => sx(r.m), (r) => sy(r.p85));
  const p50Path = toPath(table, (r) => sx(r.m), (r) => sy(r.p50));
  const p15Path = toPath(table, (r) => sx(r.m), (r) => sy(r.p15));

  // Y grid ticks
  const yTicks = isWeight ? [4, 8, 12, 16, 20, 24] : [50, 65, 80, 95, 110, 125];
  const xTicks = [0, 12, 24, 36, 48, 60, 72];

  const gridSvg = [
    ...yTicks.map((val) => {
      const y = sy(val).toFixed(1);
      return `<line x1="${pad.left}" y1="${y}" x2="${width - pad.right}" y2="${y}" class="chart-grid" />
        <text x="${pad.left - 8}" y="${(Number(y) + 4).toFixed(1)}" text-anchor="end" class="chart-axis-text">${val}</text>`;
    }),
    ...xTicks.map((m) => {
      const x = sx(m).toFixed(1);
      const label = m === 0 ? '出生' : `${m / 12}岁`;
      return `<line x1="${x}" y1="${pad.top}" x2="${x}" y2="${height - pad.bottom}" class="chart-grid chart-grid-v" />
        <text x="${x}" y="${height - pad.bottom + 18}" text-anchor="middle" class="chart-axis-text">${label}</text>`;
    }),
  ].join('');

  // Actual child line and markers
  const childPath = points.length >= 2 ? `<path d="${toPath(points, (p) => sx(p.m), (p) => sy(p.v))}" class="chart-child-line" />` : '';
  const childDots = points
    .map((p, idx) => {
      const cx = sx(p.m).toFixed(1);
      const cy = sy(p.v).toFixed(1);
      const isLast = idx === points.length - 1;
      const labelY = Math.max(pad.top + 14, Number(cy) - 10).toFixed(1);
      const labelAnchor = Number(cx) > width - 90 ? 'end' : 'middle';
      const labelText = isLast ? `${p.v}${unit}` : '';
      return `<g class="chart-point">
        <circle cx="${cx}" cy="${cy}" r="${isLast ? 5.5 : 4.2}" class="chart-dot${isLast ? ' is-latest' : ''}">
          <title>${escapeXml(`${p.date}（${Math.round(p.m)}月龄）：${p.v} ${unit}${p.note ? ` · ${p.note}` : ''}`)}</title>
        </circle>
        ${labelText ? `<text x="${cx}" y="${labelY}" text-anchor="${labelAnchor}" class="chart-point-label">${escapeXml(labelText)}</text>` : ''}
      </g>`;
    })
    .join('');

  const lastRef = table[table.length - 1];
  const refLabels = `
    <text x="${(sx(lastRef.m) - 4).toFixed(1)}" y="${(sy(lastRef.p85) - 5).toFixed(1)}" text-anchor="end" class="chart-ref-tag">P85</text>
    <text x="${(sx(lastRef.m) - 4).toFixed(1)}" y="${(sy(lastRef.p50) - 5).toFixed(1)}" text-anchor="end" class="chart-ref-tag is-p50">P50</text>
    <text x="${(sx(lastRef.m) - 4).toFixed(1)}" y="${(sy(lastRef.p15) + 12).toFixed(1)}" text-anchor="end" class="chart-ref-tag">P15</text>
  `;

  return `<svg viewBox="0 0 ${width} ${height}" class="growth-svg" role="img" aria-label="WHO 男童 0 至 6 岁${isWeight ? '体重' : '身高'}生长曲线">
    ${gridSvg}
    <path d="${bandPath}" class="chart-who-band" />
    <path d="${p85Path}" class="chart-who-edge" />
    <path d="${p15Path}" class="chart-who-edge" />
    <path d="${p50Path}" class="chart-who-p50" />
    ${refLabels}
    ${childPath}
    ${childDots}
    <text x="${pad.left}" y="13" class="chart-unit-label">单位：${unit}（阴影带为 WHO 男童 P15–P85）</text>
  </svg>`;
}
