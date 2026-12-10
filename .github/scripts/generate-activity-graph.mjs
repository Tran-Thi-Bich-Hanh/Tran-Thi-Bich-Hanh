import fs from 'node:fs';
import path from 'node:path';

const USERNAME =
  process.env.GITHUB_USERNAME ||
  process.env.GITHUB_REPOSITORY_OWNER ||
  'Tran-Thi-Bich-Hanh';
const TOKEN = (process.env.GITHUB_TOKEN || '').trim();
const OUTPUT_DIR = process.env.OUTPUT_DIR || 'dist';
const RAW_DAYS = Number(process.env.DAYS || 31);
const DAYS = Math.max(7, Number.isFinite(RAW_DAYS) ? Math.floor(RAW_DAYS) : 31);

const USE_MOCK = process.argv.includes('--mock');
const USE_MOCK_ZERO = process.argv.includes('--mock-zero');

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toUtcIsoDate(date) {
  return date.toISOString().slice(0, 10);
}

function formatShortUtcDate(isoDate) {
  const [year, month, day] = isoDate.split('-').map(Number);
  return `${MONTHS[month - 1]} ${day}`;
}

function buildMockDays(days, zero = false) {
  const pattern = [
    2, 5, 1, 0, 4, 7, 3, 0, 0, 6,
    9, 4, 2, 1, 0, 8, 12, 5, 3, 2,
    0, 4, 6, 11, 7, 3, 0, 2, 8, 4, 6,
  ];
  const today = new Date();
  const result = [];
  for (let i = days - 1; i >= 0; i--) {
    const d = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate() - i));
    const idx = (days - 1 - i) % pattern.length;
    result.push({
      date: toUtcIsoDate(d),
      contributionCount: zero ? 0 : pattern[idx],
    });
  }
  return result;
}

async function fetchFromGraphQL(username, token, days) {
  const to = new Date();
  const from = new Date(to.getTime() - (days + 5) * 86_400_000);
  const query = `
    query ($username: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $username) {
        contributionsCollection(from: $from, to: $to) {
          contributionCalendar {
            weeks {
              contributionDays {
                date
                contributionCount
              }
            }
          }
        }
      }
    }
  `;

  const res = await fetch('https://api.github.com/graphql', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'contribution-waves-action',
    },
    body: JSON.stringify({
      query,
      variables: {
        username,
        from: from.toISOString(),
        to: to.toISOString(),
      },
    }),
  });

  if (!res.ok) {
    throw new Error(`GraphQL HTTP ${res.status}: ${await res.text()}`);
  }

  const json = await res.json();
  if (Array.isArray(json.errors) && json.errors.length > 0) {
    throw new Error(`GraphQL errors: ${JSON.stringify(json.errors)}`);
  }

  const weeks = json?.data?.user?.contributionsCollection?.contributionCalendar?.weeks;
  if (!Array.isArray(weeks)) {
    throw new Error('GraphQL response missing contributionCalendar.weeks');
  }

  const todayIso = toUtcIsoDate(to);
  const flattened = weeks
    .flatMap((week) => (Array.isArray(week.contributionDays) ? week.contributionDays : []))
    .filter((d) => typeof d?.date === 'string' && d.date <= todayIso)
    .map((d) => ({
      date: d.date,
      contributionCount: Math.max(0, Number(d.contributionCount) || 0),
    }))
    .sort((a, b) => a.date.localeCompare(b.date));

  if (flattened.length < 7) {
    throw new Error(`GraphQL returned too few days (${flattened.length})`);
  }

  return flattened.slice(-days);
}

async function fetchFromPublicCalendar(username, days) {
  const url = `https://github.com/users/${encodeURIComponent(username)}/contributions`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'contribution-waves-action',
      Accept: 'text/html',
    },
  });

  if (!res.ok) {
    throw new Error(`Public calendar HTTP ${res.status}`);
  }

  const html = await res.text();
  const idToDate = new Map();
  const tdRegex = /<td\b[^>]*>/gi;
  let tdMatch;
  while ((tdMatch = tdRegex.exec(html)) !== null) {
    const tag = tdMatch[0];
    const dateMatch = tag.match(/\bdata-date="(\d{4}-\d{2}-\d{2})"/i);
    const idMatch = tag.match(/\bid="([^"]+)"/i);
    if (dateMatch && idMatch) {
      idToDate.set(idMatch[1], dateMatch[1]);
    }
  }

  const dateToCount = new Map();
  const tooltipRegex = /<tool-tip\b[^>]*\bfor="([^"]+)"[^>]*>([^<]+)<\/tool-tip>/gi;
  let tipMatch;
  while ((tipMatch = tooltipRegex.exec(html)) !== null) {
    const targetId = tipMatch[1];
    const text = tipMatch[2].trim();
    const date = idToDate.get(targetId);
    if (!date) continue;

    let count = 0;
    if (!/^No contributions/i.test(text)) {
      const numMatch = text.match(/(\d+)\s+contribution/i);
      count = numMatch ? Number(numMatch[1]) : 0;
    }
    dateToCount.set(date, count);
  }

  const todayIso = toUtcIsoDate(new Date());
  const sorted = Array.from(dateToCount.entries())
    .filter(([date]) => date <= todayIso)
    .map(([date, contributionCount]) => ({ date, contributionCount }))
    .sort((a, b) => a.date.localeCompare(b.date));

  if (sorted.length < 7) {
    throw new Error(`Public calendar HTML parsed only ${sorted.length} days`);
  }

  return sorted.slice(-days);
}

async function getContributionDays() {
  if (USE_MOCK_ZERO) {
    return buildMockDays(DAYS, true);
  }
  if (USE_MOCK) {
    return buildMockDays(DAYS, false);
  }

  if (TOKEN) {
    try {
      return await fetchFromGraphQL(USERNAME, TOKEN, DAYS);
    } catch (err) {
      console.warn(`[warn] GraphQL fetch failed, falling back to public calendar: ${err.message}`);
    }
  } else {
    console.warn('[warn] GITHUB_TOKEN not set; using public contribution calendar fallback.');
  }

  return await fetchFromPublicCalendar(USERNAME, DAYS);
}

function computeNiceScale(maxCount, tickCount = 4) {
  if (maxCount <= 0) {
    return { step: 1, yMax: tickCount };
  }
  const rawStep = maxCount / tickCount;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const candidates = [1, 2, 5, 10];
  let step = magnitude;
  for (const c of candidates) {
    const candidate = c * magnitude;
    if (candidate * tickCount >= maxCount) {
      step = Math.max(1, Math.round(candidate));
      break;
    }
  }
  if (step * tickCount < maxCount) {
    step = Math.ceil(rawStep);
  }
  return { step, yMax: step * tickCount };
}

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

/**
 * Fritsch-Carlson monotone cubic Hermite spline converted to SVG cubic Beziers.
 * Prevents overshoot below the baseline or above yMax.
 */
function buildSmoothPaths(points, plotTop, plotBottom) {
  const n = points.length;
  if (n === 0) return { linePath: '', areaPath: '' };
  if (n === 1) {
    const p = points[0];
    return {
      linePath: `M ${p.x.toFixed(2)} ${p.y.toFixed(2)}`,
      areaPath: `M ${p.x.toFixed(2)} ${p.y.toFixed(2)} L ${p.x.toFixed(2)} ${plotBottom.toFixed(2)} Z`,
    };
  }

  const h = new Array(n - 1);
  const delta = new Array(n - 1);
  for (let i = 0; i < n - 1; i++) {
    h[i] = points[i + 1].x - points[i].x;
    delta[i] = h[i] === 0 ? 0 : (points[i + 1].y - points[i].y) / h[i];
  }

  const m = new Array(n).fill(0);
  m[0] = delta[0];
  m[n - 1] = delta[n - 2];

  for (let i = 1; i < n - 1; i++) {
    if (delta[i - 1] === 0 || delta[i] === 0 || (delta[i - 1] > 0) !== (delta[i] > 0)) {
      m[i] = 0;
    } else {
      m[i] = (2 * delta[i - 1] * delta[i]) / (delta[i - 1] + delta[i]);
    }
  }

  for (let i = 0; i < n - 1; i++) {
    if (delta[i] === 0) {
      m[i] = 0;
      m[i + 1] = 0;
    } else {
      const a = m[i] / delta[i];
      const b = m[i + 1] / delta[i];
      const s = a * a + b * b;
      if (s > 9) {
        const tau = 3 / Math.sqrt(s);
        m[i] = tau * a * delta[i];
        m[i + 1] = tau * b * delta[i];
      }
    }
  }

  const segments = [`M ${points[0].x.toFixed(2)} ${points[0].y.toFixed(2)}`];
  for (let i = 0; i < n - 1; i++) {
    const cx1 = points[i].x + h[i] / 3;
    const cy1 = clamp(points[i].y + (m[i] * h[i]) / 3, plotTop, plotBottom);
    const cx2 = points[i + 1].x - h[i] / 3;
    const cy2 = clamp(points[i + 1].y - (m[i + 1] * h[i]) / 3, plotTop, plotBottom);
    segments.push(
      `C ${cx1.toFixed(2)} ${cy1.toFixed(2)}, ${cx2.toFixed(2)} ${cy2.toFixed(2)}, ${points[i + 1].x.toFixed(2)} ${points[i + 1].y.toFixed(2)}`
    );
  }

  const linePath = segments.join(' ');
  const first = points[0];
  const last = points[n - 1];
  const areaPath = `${linePath} L ${last.x.toFixed(2)} ${plotBottom.toFixed(2)} L ${first.x.toFixed(2)} ${plotBottom.toFixed(2)} Z`;

  return { linePath, areaPath };
}

function getXLabelIndices(length) {
  const targetCount = 6;
  const indices = new Set([0]);
  for (let k = 1; k < targetCount - 1; k++) {
    const idx = Math.round((k * (length - 1)) / (targetCount - 1));
    if (length - 1 - idx >= 3) {
      indices.add(idx);
    }
  }
  indices.add(length - 1);
  return Array.from(indices).sort((a, b) => a - b);
}

const THEMES = {
  dark: {
    eyebrow: '#7DD3FC',
    title: '#F0F9FF',
    subtitle: '#94A3B8',
    pillBg: '#1E293B',
    pillBgOpacity: '0.72',
    pillStroke: '#334155',
    pillText: '#A5F3FC',
    grid: '#334155',
    gridOpacity: '0.55',
    axis: '#334155',
    axisText: '#94A3B8',
    line: '#7DD3FC',
    areaStart: '#38BDF8',
    areaStartOpacity: '0.36',
    areaEnd: '#38BDF8',
    areaEndOpacity: '0.02',
    pointFill: '#F9A8D4',
    pointStroke: '#0D1117',
    peakHalo: '#F9A8D4',
    peakHaloOpacity: '0.24',
    peakLabel: '#F9A8D4',
  },
  light: {
    eyebrow: '#0284C7',
    title: '#0F4C81',
    subtitle: '#64748B',
    pillBg: '#E0F2FE',
    pillBgOpacity: '0.85',
    pillStroke: '#BAE6FD',
    pillText: '#0F4C81',
    grid: '#CBD5E1',
    gridOpacity: '0.75',
    axis: '#CBD5E1',
    axisText: '#64748B',
    line: '#38BDF8',
    areaStart: '#BAE6FD',
    areaStartOpacity: '0.75',
    areaEnd: '#BAE6FD',
    areaEndOpacity: '0.06',
    pointFill: '#FB7185',
    pointStroke: '#FFFFFF',
    peakHalo: '#FB7185',
    peakHaloOpacity: '0.22',
    peakLabel: '#E11D48',
  },
};

function renderSvg(daysData, themeName, username) {
  const palette = THEMES[themeName];
  const width = 900;
  const height = 320;
  const plotLeft = 56;
  const plotRight = 864;
  const plotTop = 84;
  const plotBottom = 266;
  const plotWidth = plotRight - plotLeft;
  const plotHeight = plotBottom - plotTop;

  const total = daysData.reduce((sum, d) => sum + d.contributionCount, 0);
  let peak = 0;
  let peakIdx = -1;
  daysData.forEach((d, idx) => {
    if (d.contributionCount > peak) {
      peak = d.contributionCount;
      peakIdx = idx;
    }
  });

  const tickCount = 4;
  const { step, yMax } = computeNiceScale(peak, tickCount);

  const points = daysData.map((d, idx) => {
    const x =
      daysData.length === 1
        ? plotLeft + plotWidth / 2
        : plotLeft + (idx / (daysData.length - 1)) * plotWidth;
    const y = plotBottom - (d.contributionCount / yMax) * plotHeight;
    return { x, y, ...d };
  });

  const { linePath, areaPath } = buildSmoothPaths(points, plotTop, plotBottom);
  const gradId = `areaGrad-${themeName}`;

  const summaryText = `${total} contributions · Peak ${peak}/day`;
  const pillWidth = Math.round(summaryText.length * 6.9 + 26);
  const pillX = plotRight - pillWidth;

  const gridLines = [];
  for (let i = 0; i <= tickCount; i++) {
    const val = i * step;
    const y = plotBottom - (val / yMax) * plotHeight;
    if (i === 0) {
      gridLines.push(
        `<line x1="${plotLeft}" y1="${y.toFixed(2)}" x2="${plotRight}" y2="${y.toFixed(2)}" stroke="${palette.axis}" stroke-width="1.5" />`
      );
    } else {
      gridLines.push(
        `<line x1="${plotLeft}" y1="${y.toFixed(2)}" x2="${plotRight}" y2="${y.toFixed(2)}" stroke="${palette.grid}" stroke-opacity="${palette.gridOpacity}" stroke-width="1" stroke-dasharray="4 5" />`
      );
    }
    gridLines.push(
      `<text x="${plotLeft - 12}" y="${(y + 4).toFixed(2)}" text-anchor="end" class="mono" font-size="11" fill="${palette.axisText}">${val}</text>`
    );
  }

  const xLabelIndices = getXLabelIndices(daysData.length);
  const xLabels = xLabelIndices.map((idx, pos) => {
    const p = points[idx];
    const anchor = pos === 0 ? 'start' : pos === xLabelIndices.length - 1 ? 'end' : 'middle';
    return `<text x="${p.x.toFixed(2)}" y="${plotBottom + 24}" text-anchor="${anchor}" class="mono" font-size="11" fill="${palette.axisText}">${escapeXml(formatShortUtcDate(p.date))}</text>`;
  });

  const pointDots = points.map((p, idx) => {
    const isPeak = peak > 0 && idx === peakIdx;
    if (isPeak) {
      const labelY = Math.max(plotTop - 6, p.y - 11);
      return [
        `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="8" fill="${palette.peakHalo}" fill-opacity="${palette.peakHaloOpacity}" />`,
        `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="4.5" fill="${palette.pointFill}" stroke="${palette.pointStroke}" stroke-width="1.75" />`,
        `<text x="${p.x.toFixed(2)}" y="${labelY.toFixed(2)}" text-anchor="middle" class="mono" font-size="11" font-weight="700" fill="${palette.peakLabel}">${p.contributionCount}</text>`,
      ].join('\n    ');
    }
    if (p.contributionCount > 0) {
      return `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="3.5" fill="${palette.pointFill}" stroke="${palette.pointStroke}" stroke-width="1.5" />`;
    }
    return `<circle cx="${p.x.toFixed(2)}" cy="${p.y.toFixed(2)}" r="2" fill="${palette.line}" fill-opacity="0.55" />`;
  });

  const ariaLabel = `Contribution Waves for ${username}: ${total} contributions over the last ${daysData.length} days`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="${escapeXml(ariaLabel)}">
  <defs>
    <style>
      .sans { font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; }
      .mono { font-family: 'JetBrains Mono', 'Fira Code', Consolas, monospace; }
    </style>
    <linearGradient id="${gradId}" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="${palette.areaStart}" stop-opacity="${palette.areaStartOpacity}" />
      <stop offset="100%" stop-color="${palette.areaEnd}" stop-opacity="${palette.areaEndOpacity}" />
    </linearGradient>
  </defs>

  <!-- Header -->
  <text x="48" y="28" class="mono" font-size="11" font-weight="700" fill="${palette.eyebrow}" letter-spacing="1.4">SONAR TELEMETRY  //  LAST ${daysData.length} DAYS</text>
  <text x="48" y="54" class="sans" font-size="20" font-weight="800" fill="${palette.title}">Contribution Waves</text>

  <!-- Summary Pill -->
  <rect x="${pillX}" y="27" width="${pillWidth}" height="28" rx="14" fill="${palette.pillBg}" fill-opacity="${palette.pillBgOpacity}" stroke="${palette.pillStroke}" stroke-width="1" />
  <text x="${plotRight - pillWidth / 2}" y="45" text-anchor="middle" class="mono" font-size="11.5" font-weight="600" fill="${palette.pillText}">${escapeXml(summaryText)}</text>

  <!-- Grid & Y Axis -->
  <g>
    ${gridLines.join('\n    ')}
  </g>

  <!-- Area & Wave Line -->
  <path d="${areaPath}" fill="url(#${gradId})" />
  <path d="${linePath}" fill="none" stroke="${palette.line}" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" />

  <!-- Data Points -->
  <g>
    ${pointDots.join('\n    ')}
  </g>

  <!-- X Axis Dates -->
  <g>
    ${xLabels.join('\n    ')}
  </g>
</svg>
`;
}

async function main() {
  const daysData = await getContributionDays();
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const darkSvg = renderSvg(daysData, 'dark', USERNAME);
  const lightSvg = renderSvg(daysData, 'light', USERNAME);

  const darkPath = path.join(OUTPUT_DIR, 'activity-graph-dark.svg');
  const lightPath = path.join(OUTPUT_DIR, 'activity-graph-light.svg');

  fs.writeFileSync(darkPath, darkSvg, 'utf8');
  fs.writeFileSync(lightPath, lightSvg, 'utf8');

  console.log(`Generated ${darkPath} and ${lightPath} (${daysData.length} days, user=${USERNAME})`);
}

main().catch((err) => {
  console.error('[error] Failed to generate contribution waves SVG:', err);
  process.exit(1);
});
