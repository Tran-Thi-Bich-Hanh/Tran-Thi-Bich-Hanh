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
  const [, month, day] = isoDate.split('-').map(Number);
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
  const from = new Date(to.getTime() - 365 * 86_400_000);
  const query = `
    query ($username: String!, $from: DateTime!, $to: DateTime!) {
      user(login: $username) {
        contributionsCollection(from: $from, to: $to) {
          contributionCalendar {
            totalContributions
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

  const calendar = json?.data?.user?.contributionsCollection?.contributionCalendar;
  const weeks = calendar?.weeks;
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

  const summed = flattened.reduce((s, d) => s + d.contributionCount, 0);
  return {
    days31: flattened.slice(-days),
    totalContributions1Y: Number(calendar.totalContributions) || summed,
  };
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

  return {
    days31: sorted.slice(-days),
    totalContributions1Y: sorted.reduce((s, d) => s + d.contributionCount, 0),
  };
}

async function safeFetchJson(url, headers) {
  try {
    const res = await fetch(url, { headers });
    if (!res.ok) {
      console.warn(`[warn] REST fetch ${url} returned HTTP ${res.status}`);
      return null;
    }
    return await res.json();
  } catch (err) {
    console.warn(`[warn] REST fetch ${url} failed: ${err.message}`);
    return null;
  }
}

async function fetchProfileStats(username, token) {
  const headers = {
    'User-Agent': 'contribution-waves-action',
    Accept: 'application/vnd.github+json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
  const encodedUser = encodeURIComponent(username);

  const [userJson, reposJson, prsJson, issuesJson] = await Promise.all([
    safeFetchJson(`https://api.github.com/users/${encodedUser}`, headers),
    safeFetchJson(`https://api.github.com/users/${encodedUser}/repos?per_page=100&type=owner`, headers),
    safeFetchJson(`https://api.github.com/search/issues?q=author:${encodedUser}+type:pr&per_page=1`, headers),
    safeFetchJson(`https://api.github.com/search/issues?q=author:${encodedUser}+type:issue&per_page=1`, headers),
  ]);

  const stars = Array.isArray(reposJson)
    ? reposJson.reduce((sum, repo) => sum + (Number(repo?.stargazers_count) || 0), 0)
    : 0;

  return {
    displayName: (userJson && typeof userJson.name === 'string' && userJson.name.trim()) || username,
    publicRepos: Math.max(0, Number(userJson?.public_repos) || 0),
    followers: Math.max(0, Number(userJson?.followers) || 0),
    stars,
    prs: Math.max(0, Number(prsJson?.total_count) || 0),
    issues: Math.max(0, Number(issuesJson?.total_count) || 0),
  };
}

async function getContributionAndProfileData() {
  if (USE_MOCK_ZERO) {
    return {
      daysData: buildMockDays(DAYS, true),
      stats: {
        displayName: USERNAME,
        totalContributions1Y: 0,
        stars: 0,
        prs: 0,
        issues: 0,
        publicRepos: 0,
      },
    };
  }
  if (USE_MOCK) {
    return {
      daysData: buildMockDays(DAYS, false),
      stats: {
        displayName: 'Tran Thi Bich Hanh',
        totalContributions1Y: 267,
        stars: 14,
        prs: 18,
        issues: 9,
        publicRepos: 12,
      },
    };
  }

  let calendarData = null;
  if (TOKEN) {
    try {
      calendarData = await fetchFromGraphQL(USERNAME, TOKEN, DAYS);
    } catch (err) {
      console.warn(`[warn] GraphQL fetch failed, falling back to public calendar: ${err.message}`);
    }
  } else {
    console.warn('[warn] GITHUB_TOKEN not set; using public contribution calendar fallback.');
  }

  if (!calendarData) {
    calendarData = await fetchFromPublicCalendar(USERNAME, DAYS);
  }

  const profileStats = await fetchProfileStats(USERNAME, TOKEN);

  return {
    daysData: calendarData.days31,
    stats: {
      ...profileStats,
      totalContributions1Y: calendarData.totalContributions1Y,
    },
  };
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
    statsTitle: '#A5F3FC',
    statsText: '#E2E8F0',
    statsMuted: '#94A3B8',
    statsIcon: '#F9A8D4',
    ringTrack: '#334155',
    ringProgress: '#7DD3FC',
    rankText: '#F0F9FF',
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
    statsTitle: '#0F4C81',
    statsText: '#334155',
    statsMuted: '#64748B',
    statsIcon: '#F472B6',
    ringTrack: '#CBD5E1',
    ringProgress: '#38BDF8',
    rankText: '#16324F',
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

function renderActivityGraphSvg(daysData, themeName, username) {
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

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(ariaLabel)}">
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

function computeRank(stats) {
  const score =
    stats.stars * 3 +
    stats.totalContributions1Y * 0.25 +
    stats.prs * 4 +
    stats.issues * 2 +
    stats.publicRepos * 2;

  if (score <= 0) {
    return { rank: 'B', progress: 0 };
  }

  let rank = 'B';
  if (score >= 300) rank = 'S';
  else if (score >= 160) rank = 'A+';
  else if (score >= 85) rank = 'A';
  else if (score >= 40) rank = 'B+';

  const progress = clamp(score / 320, 0.08, 0.96);
  return { rank, progress };
}

function renderStatsSvg(stats, themeName) {
  const palette = THEMES[themeName];
  const width = 460;
  const height = 195;

  const cx = 386;
  const cy = 108;
  const r = 40;
  const circumference = 2 * Math.PI * r;
  const { rank, progress } = computeRank(stats);
  const dashOffset = circumference * (1 - progress);

  const rows = [
    {
      label: 'Total Stars Earned:',
      value: stats.stars.toLocaleString('en-US'),
      icon: `<path d="M8 .25a.75.75 0 0 1 .673.418l1.882 3.815 4.21.612a.75.75 0 0 1 .416 1.279l-3.046 2.97.719 4.192a.75.75 0 0 1-1.088.791L8 12.347l-3.766 1.98a.75.75 0 0 1-1.088-.79l.72-4.194L.818 6.374a.75.75 0 0 1 .416-1.28l4.21-.611L7.327.668A.75.75 0 0 1 8 .25Z" />`,
    },
    {
      label: 'Contributions (1Y):',
      value: stats.totalContributions1Y.toLocaleString('en-US'),
      icon: `<path d="M11.93 8.5a4.002 4.002 0 0 1-7.86 0H.75a.75.75 0 0 1 0-1.5h3.32a4.002 4.002 0 0 1 7.86 0h3.32a.75.75 0 0 1 0 1.5Zm-1.43-.75a2.5 2.5 0 1 0-5 0 2.5 2.5 0 0 0 5 0Z" />`,
    },
    {
      label: 'Total PRs:',
      value: stats.prs.toLocaleString('en-US'),
      icon: `<path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z" />`,
    },
    {
      label: 'Total Issues:',
      value: stats.issues.toLocaleString('en-US'),
      icon: `<path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z" /><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z" />`,
    },
    {
      label: 'Public Repositories:',
      value: stats.publicRepos.toLocaleString('en-US'),
      icon: `<path d="M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 1 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5Zm10.5-1h-8a1 1 0 0 0-1 1v6.708A2.486 2.486 0 0 1 4.5 9h8ZM5 12.25a.25.25 0 0 1 .25-.25h3.5a.25.25 0 0 1 .25.25v3.25a.25.25 0 0 1-.4.2l-1.45-1.087a.249.249 0 0 0-.3 0L5.4 15.7a.25.25 0 0 1-.4-.2Z" />`,
    },
  ];

  const startY = 66;
  const rowStep = 26;
  const rowsSvg = rows
    .map((row, idx) => {
      const y = startY + idx * rowStep;
      const iconY = y - 12;
      return `
    <g transform="translate(24, ${iconY})" fill="${palette.statsIcon}">
      ${row.icon}
    </g>
    <text x="48" y="${y}" class="sans" font-size="13.5" font-weight="600" fill="${palette.statsText}">${escapeXml(row.label)}</text>
    <text x="295" y="${y}" text-anchor="end" class="sans" font-size="13.5" font-weight="700" fill="${palette.statsText}">${escapeXml(row.value)}</text>`;
    })
    .join('');

  const title = `${stats.displayName}'s GitHub Stats`;
  const ariaLabel = `${title}: ${stats.stars} stars, ${stats.totalContributions1Y} contributions, ${stats.prs} PRs, ${stats.issues} issues, ${stats.publicRepos} repositories`;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${escapeXml(ariaLabel)}">
  <defs>
    <style>
      .sans { font-family: 'Segoe UI', -apple-system, BlinkMacSystemFont, 'Helvetica Neue', sans-serif; }
      .mono { font-family: 'JetBrains Mono', 'Fira Code', Consolas, monospace; }
    </style>
  </defs>

  <!-- Title -->
  <text x="24" y="34" class="sans" font-size="17" font-weight="700" fill="${palette.statsTitle}">${escapeXml(title)}</text>

  <!-- Stat Rows -->
  <g>${rowsSvg}
  </g>

  <!-- Ocean Rank Ring -->
  <g>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${palette.ringTrack}" stroke-width="6" />
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke="${palette.ringProgress}" stroke-width="6" stroke-linecap="round" stroke-dasharray="${circumference.toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 ${cx} ${cy})" />
    <text x="${cx}" y="${cy + 9}" text-anchor="middle" class="sans" font-size="26" font-weight="800" fill="${palette.rankText}">${escapeXml(rank)}</text>
  </g>
</svg>
`;
}

async function main() {
  const { daysData, stats } = await getContributionAndProfileData();
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });

  const files = [
    ['activity-graph-dark.svg', renderActivityGraphSvg(daysData, 'dark', USERNAME)],
    ['activity-graph-light.svg', renderActivityGraphSvg(daysData, 'light', USERNAME)],
    ['github-stats-dark.svg', renderStatsSvg(stats, 'dark')],
    ['github-stats-light.svg', renderStatsSvg(stats, 'light')],
  ];

  for (const [name, content] of files) {
    fs.writeFileSync(path.join(OUTPUT_DIR, name), content, 'utf8');
  }

  console.log(
    `Generated 4 SVGs in ${OUTPUT_DIR} (${daysData.length} days, 1Y=${stats.totalContributions1Y}, stars=${stats.stars}, user=${USERNAME})`
  );
}

main().catch((err) => {
  console.error('[error] Failed to generate GitHub SVGs:', err);
  process.exit(1);
});
