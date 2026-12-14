import { describe, expect, it } from 'vitest';
import { benchmarkPreview, dailyTokenUsage, dateRange, makeStory, type Report } from './story';
import { storyHtml } from './export';
import { networkLayout } from './network';

const empty: Report = {
  start: '2024-02-01', end: '2024-02-29',
  models: [], hours: {}, days: {}, chats: [], chatCount: 0,
  largest: null, longest: null, replayed: 0, partial: false, handoffs: null,
};

describe('Wrapped calendar periods', () => {
  it('includes the whole leap month when generated on its last day', () => {
    expect(dateRange(1, new Date(2024, 1, 29))).toEqual({ start: '2024-02-01', end: '2024-02-29' });
  });
  it('covers trailing months across a year boundary', () => {
    expect(dateRange(3, new Date(2026, 0, 15))).toEqual({ start: '2025-10-16', end: '2026-01-15' });
  });
});

it('shows the empty state for days without activity', () => {
  expect(makeStory(empty, ['messages'], 'en', '16:9').slides).toHaveLength(0);
});

const history: Report = {
  ...empty,
  hours: { Codex: [0, 0, 0, 15], 'Claude Code': [0, 0, 5] },
  days: { '2024-02-02': 5, '2024-02-27': 3, '2024-02-28': 12 },
  models: [{ agent: 'Codex', model: 'test-model', counts: [12, 4, 0, 0], cost: 0.8 }],
  chats: [{ agent: 'Codex', messages: 15 }], chatCount: 1,
};

describe('token usage comparison', () => {
  function sample(total: number, overrides: Partial<Report> = {}): Report {
    return { ...history, start: '2026-04-01', end: '2026-04-30',
      models: [{ agent: 'Codex', model: 'example', counts: [1, 2, 3, total - 6], cost: null }], ...overrides };
  }
  it.each([
    [30_000_000, 'Top 63.3%'], [51_000_000, 'Top 50%'],
    [380_000_000, 'Top 10%'], [10_000_000_000, 'Top 0.0378%'],
    [1_120, 'Below 1st percentile'], [300_000_000_000, 'Top <0.00001%'],
  ] as const)('estimates the percentage for %i tokens including cache', (total, percentile) => {
    const story = makeStory(sample(total), ['tokens'], 'en', '16:9');
    expect(story.slides[0].comparison?.percentile).toBe(percentile);
    expect(storyHtml(story)).not.toMatch(/Model estimate|Jellyfish/);
  });
  it.each([
    ['en', '16:9', 'Top 0.00113%'], ['tr', '9:16', 'İlk %0,00113'],
  ] as const)('exports the 39B / 30 day estimate without a global position in %s', (lang, aspect, label) => {
    const report = sample(39_000_000_000, { start: '2026-11-14', end: '2026-12-13' });
    const story = makeStory(report, ['tokens'], lang, aspect);
    expect(story.slides[0].comparison?.percentile).toBe(label);
    expect(storyHtml(story)).toContain(label);
    expect(JSON.stringify(story.slides[0])).not.toMatch(/#\d|worldwide|rank|dünya|sıralama/i);
  });
  it.each([
    ['2026-04-01', 1], ['2026-04-10', 10], ['2026-04-30', 30], ['2026-05-10', 40],
  ] as const)('ranks a steady 10M/day the same through %s, even with idle days', (end, days) => {
    const total = days * 10_000_000;
    const report = sample(total, { end, days: { '2026-04-01': 3 } });
    expect(dailyTokenUsage(report, total)).toEqual({ days, average: 10_000_000 });
    const story = makeStory(report, ['tokens'], 'en', '16:9');
    expect(story.slides[0].comparison).toMatchObject({ rate: '10M/day', percentile: 'Top 12.9%' });
    expect(story.slides[0].detail).toContain(days === 1 ? '1 day' : days + ' days');
    expect(storyHtml(story)).toContain('10M/day');
  });
  it('uses unrounded daily averages for percentiles even when the display rates match', () => {
    const estimate = (total: number) => makeStory(sample(total, { end: '2026-05-10' }), ['tokens'], 'en', '16:9')
      .slides[0].comparison;
    expect(estimate(67_840_000)).toMatchObject({ rate: '1.7M/day', percentile: 'Top 50.1%' });
    expect(estimate(68_160_000)).toMatchObject({ rate: '1.7M/day', percentile: 'Top 49.9%' });
    expect(benchmarkPreview('en')).toContain('1.7M/day');
    expect(benchmarkPreview('en')).toContain('12.67M/day');
  });
  it('includes leap days, keeps the total, and localizes the daily rate in exports', () => {
    const report = sample(760_000_000, { start: '2024-01-01', end: '2024-02-29' });
    const story = makeStory(report, ['tokens'], 'tr', '9:16');
    expect(story.slides[0].detail).toContain('760.000.000');
    expect(story.slides[0].detail).toContain('60 gün');
    expect(story.slides[0].comparison?.rate).toMatch(/12,67.*\/gün/);
    expect(storyHtml(story)).toContain('İlk %10');
    expect(storyHtml(story)).not.toMatch(/Model tahmini|Jellyfish/);
  });
  it('omits comparisons for invalid ranges, partial scans, missing data and opt-outs', () => {
    for (const overrides of [{ end: '2026-03-31' }, { partial: true }, { models: [] }]) {
      expect(makeStory(sample(900_000_000, overrides), ['tokens'], 'en', '16:9').slides.some(s => s.comparison)).toBe(false);
    }
    expect(makeStory(sample(380_000_000), ['tokens'], 'en', '16:9', false).slides[0].comparison).toBeUndefined();
    expect(storyHtml(makeStory(sample(380_000_000), ['tokens'], 'en', '16:9', false))).toContain('12.67M/day');
    expect(makeStory(sample(380_000_000), ['messages'], 'en', '16:9').slides.some(s => s.comparison)).toBe(false);
    expect(makeStory(history, ['tokens'], 'en', '16:9').slides[0].comparison).toBeDefined();
  });
});

it('bookends multiple chapters with a personal story based on the selected history', () => {
  const { slides } = makeStory(history, ['messages', 'rhythm', 'streak'], 'en', '16:9');
  expect(slides.map(s => s.id)).toEqual(['intro', 'messages', 'rhythm', 'streak', 'finale']);
  expect(slides[0].value).toBe('3 days');
  expect(slides[0].detail).toContain('Feb 28, 2024');
  expect(slides[1].detail).toContain('75%');
  expect(slides[3].value).toBe('2 days');
  expect(slides[3].detail).toContain('Feb 27, 2024');
  expect(slides[4].value).toBe('Night owl');
  expect(slides[4].rows.map(r => r.display)).toEqual(['20', '03:00', '2 days']);
  const tr = makeStory(history, ['messages', 'rhythm'], 'tr', '9:16');
  expect(tr.slides[0].value).toBe('3 gün');
  expect(tr.slides[3].value).toBe('Gece kuşu');
});

it('keeps unselected information out of the opening and share cards', () => {
  const story = makeStory(history, ['chats', 'bubbles'], 'en', '16:9');
  expect(story.slides[0].value).toBe('2 chapters');
  const html = storyHtml(story);
  for (const hidden of ['Feb 28, 2024', '03:00', 'Night owl', 'test-model', 'Claude Code']) {
    expect(html).not.toContain(hidden);
  }
});

it('uses provider icons when the model is unknown and exports only the selected sections', () => {
  const model = '<private-test-model>';
  const report: Report = {
    ...empty,
    chats: [{ agent: 'Codex', model, messages: 4 }], chatCount: 1,
    models: [{ agent: 'Codex', model, counts: [10, 2, 0, 0], cost: null }],
  };
  const story = makeStory(report, ['chats'], 'tr', '9:16');
  expect(story.slides).toHaveLength(1);
  expect(story.slides[0].rows[0]).toEqual({ label: 'Codex', icon: 'codex', n: 4, display: '4' });
  const html = storyHtml(story);
  expect(html).toContain('Sohbet sıralaması');
  expect(html).not.toContain('private-test-model');
  const htmlWithModels = storyHtml(makeStory(report, ['models'], 'en', '16:9'));
  expect(htmlWithModels).not.toContain(model);
  expect(htmlWithModels).toContain('&lt;private-test-model&gt;');
});

it.each([['en', '16:9', '1,015'], ['tr', '9:16', '1.015']] as const)(
  'highlights the model of the actual busiest chat in %s', (lang, aspect, count) => {
    const report = { ...history, chatCount: 4, chats: [
      { agent: 'Antigravity', model: 'claude-fable-5-2', messages: 1015 },
      { agent: 'Antigravity', model: 'gemini-4-neon-high', messages: 12 },
      { agent: 'Claude Code', model: 'gpt-6-astra', messages: 8 },
      { agent: 'private-agent', model: 'custom-private', messages: 4 },
    ] };
    const story = makeStory(report, ['bubbles'], lang, aspect);
    expect(story.slides[0].detail).toContain('Fable');
    expect(story.slides[0].detail).toContain(count);
    const html = storyHtml(story);
    for (const icon of ['claude', 'gemini', 'codex', 'chat']) expect(html).toContain('data-icon="' + icon + '"');
    expect(html).not.toMatch(/#01|private|claude-fable|gemini-4|gpt-6/);
  },
);

it('draws all 65 panel bubbles and their directed exchanges without overlap or invented names', () => {
  const nodes = Array.from({ length: 65 }, (_, i) => 65 - i);
  const edges = nodes.slice(1).flatMap((n, i) => [[i, i + 1, n], [i + 1, i, 1]]);
  const handoffs = { nodes, panels: nodes.length, total: 1159, edges, actors: [{ agent: 'claude', model: 'fable' }] };
  const story = makeStory({ ...empty, handoffs }, ['handoffs'], 'en', '16:9');
  const slide = story.slides[0];
  const html = storyHtml(story);
  expect(html.match(/data-icon=/g)).toHaveLength(65);
  expect(html.match(/marker-end=/g)).toHaveLength(edges.length);
  expect(html).not.toMatch(/#01|NaN|Infinity/);
  expect(slide.detail).toContain('Fable');
  const points = networkLayout(slide);
  expect(networkLayout({ ...slide })).toEqual(points);
  expect(points[0].radius).toBeGreaterThan(points[64].radius);
  for (const [i, p] of points.entries()) {
    expect(Math.max(Math.abs(p.x), Math.abs(p.y)) + p.radius).toBeLessThan(200);
    for (const q of points.slice(0, i)) {
      expect(Math.hypot(p.x - q.x, p.y - q.y)).toBeGreaterThan(p.radius + q.radius);
    }
  }
});

it('keeps total activity and removes dangling arrows when the illustration is full', () => {
  const handoffs = { total: 4500, panels: 200, nodes: Array(200).fill(45), edges: [[0, 1, 4], [0, 161, 2]] };
  const [slide] = makeStory({ ...empty, handoffs }, ['handoffs'], 'en', '16:9').slides;
  expect(slide.value).toBe('4,500');
  expect(slide.detail).toContain('200 panels exchanged messages. Showing the busiest 160.');
  expect(slide.rows).toHaveLength(160);
  expect(slide.edges).toEqual([[0, 1, 4]]);
});
