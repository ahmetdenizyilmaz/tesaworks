import { identity, type Identity, type ModelIcon } from './identity';

export type Language = 'en' | 'tr';
export type Aspect = '16:9' | '9:16';
export type Period = '1' | '3' | '6' | '12' | 'custom';
export const sections = [
  ['messages', 'Messages', 'Mesajlar', true],
  ['tokens', 'Token usage', 'Token kullanımı', true],
  ['models', 'Top models', 'En çok kullanılan modeller', true],
  ['rhythm', 'Coding rhythm', 'Çalışma ritmi', true],
  ['bubbles', 'Chat bubbles', 'Sohbet balonları', true],
  ['handoffs', 'Panel messaging', 'Paneller arası mesajlar', true],
  ['price', 'Estimated API value', 'Tahmini API değeri', false],
  ['providers', 'Agent usage mix', 'Ajan kullanım dağılımı', false],
  ['chats', 'Chat rankings', 'Sohbet sıralaması', false],
  ['streak', 'Longest active streak', 'En uzun aktif gün serisi', false],
  ['prompt', 'Longest prompt', 'En uzun istem', false],
  ['file', 'Largest transcript', 'En büyük sohbet dosyası', false],
  ['replay', 'Duplicate tokens excluded', 'Hariç tutulan yinelenen tokenlar', false],
] as const;
export type Section = (typeof sections)[number][0];
export const defaults = sections.filter((s) => s[3]).map((s) => s[0]);
export interface Report {
  start: string;
  end: string;
  models: { agent: string; model: string; counts: number[]; cost: number | null }[];
  hours: Record<string, number[]>;
  days: Record<string, number>;
  chats: (Identity & { messages: number })[];
  chatCount: number;
  largest: { agent: string; bytes: number } | null;
  longest: { agent: string; chars: number; words: number } | null;
  replayed: number;
  partial: boolean;
  handoffs: { total: number; panels: number; nodes: number[]; actors?: Identity[]; edges: number[][] } | null;
}
export type Chart = 'bars' | 'hours' | 'bubbles' | 'flow' | 'mark';
export interface Slide {
  id: Section | 'intro' | 'finale';
  headline: string;
  title: string;
  value: string;
  detail: string;
  comparison?: { percentile: string; rate: string };
  chart: Chart;
  rows: { label: string; n: number; display?: string; icon?: ModelIcon }[];
  edges?: number[][];
}
export interface Story {
  lang: Language;
  aspect: Aspect;
  period: string;
  slides: Slide[];
}

export function isoDay(d: Date) {
  return [
    String(d.getFullYear()).padStart(4, '0'),
    String(d.getMonth() + 1).padStart(2, '0'),
    String(d.getDate()).padStart(2, '0'),
  ].join('-');
}
export function dateRange(months: number, today = new Date()) {
  // Subtract calendar months from tomorrow's exclusive boundary; clamp short months.
  const until = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
  const last = new Date(until.getFullYear(), until.getMonth() - months + 1, 0);
  return {
    start: isoDay(new Date(last.getFullYear(), last.getMonth(), Math.min(until.getDate(), last.getDate()))),
    end: isoDay(today),
  };
}
// Jellyfish published two approximate monthly token thresholds in Q1 2026.
// https://jellyfish.co/blog/is-tokenmaxxing-cost-effective-new-data-from-jellyfish-explains/
// Fit a log-normal distribution to the reported median and 90th percentile.
// All other percentiles are model estimates, especially uncertain in the tails.
const dailyMedian = 51_000_000 / 30;
const dailyTopTen = 380_000_000 / 30;
const normalP90 = 1.2815515655446004;
const logStdDev = Math.log(dailyTopTen / dailyMedian) / normalP90;

// Use inclusive calendar days, including idle days. The collector's ISO dates
// parse at UTC midnight, so daylight saving changes cannot affect the divisor.
export function dailyTokenUsage({ start, end }: Pick<Report, 'start' | 'end'>, total: number) {
  const days = 1 + (Date.parse(end) - Date.parse(start)) / 86400000;
  if (!Number.isInteger(days) || days < 1 || !Number.isFinite(total) || total <= 0) return;
  return { days, average: total / days };
}

function dailyRate(average: number, lang: Language) {
  const tr = lang === 'tr';
  const format = new Intl.NumberFormat(tr ? 'tr-TR' : 'en-US', { notation: 'compact', maximumFractionDigits: 2 });
  const value = average < 0.01 ? '<' + format.format(0.01) : format.format(average);
  return value + (tr ? '/gün' : '/day');
}

export function benchmarkPreview(lang: Language) {
  return (lang === 'tr' ? 'Medyan ≈ ' : 'Median ≈ ') + dailyRate(dailyMedian, lang)
    + (lang === 'tr' ? ' · İlk %10 ≈ ' : ' · Top 10% ≈ ') + dailyRate(dailyTopTen, lang);
}

// Fraction of the modeled distribution at or above this daily average.
// Integrate the smaller normal tail directly to avoid rounding a rare result
// to zero by subtracting two nearly equal numbers. Beyond 9σ the remaining
// probability is less than 2e-19. This runs once per generated story.
function estimatedTopShare(average: number) {
  const z = Math.log(average / dailyMedian) / logStdDev;
  const start = Math.min(Math.abs(z), 9);
  const steps = 256;
  const step = (9 - start) / steps;
  const density = (x: number) => Math.exp(-x * x / 2) / Math.sqrt(2 * Math.PI);
  // Composite Simpson's rule with an even number of intervals.
  let sum = density(start) + density(9);
  for (let i = 1; i < steps; i++) sum += (i % 2 ? 4 : 2) * density(start + i * step);
  const tail = sum * step / 3;
  return z < 0 ? 1 - tail : tail;
}

function tokenComparison(average: number, rate: string, lang: Language): Slide['comparison'] {
  const tr = lang === 'tr';
  const share = estimatedTopShare(average);
  const format = new Intl.NumberFormat(tr ? 'tr-TR' : 'en-US', { style: 'percent', maximumSignificantDigits: 3 });
  const percentile = share > 0.99 ? (tr ? '1. yüzdeliğin altında' : 'Below 1st percentile')
    : (tr ? 'İlk ' : 'Top ') + (share < 1e-7 ? '<' + format.format(1e-7) : format.format(share));
  return { percentile, rate };
}

const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
export function makeStory(report: Report, selection: Section[], lang: Language, aspect: Aspect, compareTokens = true): Story {
  const local = (en: string, tr: string) => (lang === 'en' ? en : tr);
  const locale = local('en-US', 'tr-TR');
  const num = (n: number) => new Intl.NumberFormat(locale).format(n);
  const short = (n: number) =>
    new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
  const date = (s: string) =>
    new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(
      new Date(s + 'T12:00:00'),
    );
  const period = date(report.start) + ' – ' + date(report.end);
  const slides: Slide[] = [];
  const share = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 });
  const percent = (n: number, total: number) => {
    const ratio = total ? n / total : 0;
    if (ratio > 0 && ratio < .001) return '<' + share.format(.001);
    if (ratio < 1 && ratio > .999) return '>' + share.format(.999);
    return share.format(ratio);
  };
  const cards = (
    id: Section,
    headline: string,
    value: string,
    detail: string,
    chart: Chart = 'mark',
    rows: Slide['rows'] = [],
    edges?: number[][],
  ) => {
    if (!selection.includes(id)) return;
    const meta = sections.find((s) => s[0] === id)!;
    const slide: Slide = { id, headline, title: meta[lang === 'en' ? 1 : 2], value, detail, chart, rows, edges };
    slides.push(slide);
    return slide;
  };
  const sorted = (items: Record<string, number>) =>
    Object.entries(items)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([label, n]) => ({ label, n, display: short(n) }));
  const hours = Array.from({ length: 24 }, (_, i) => sum(Object.values(report.hours).map((h) => h[i] || 0)));
  const totalMessages = sum(hours);
  const categories = [0, 1, 2, 3].map((i) => sum(report.models.map((m) => m.counts[i] || 0)));
  const total = sum(categories);
  const agents: Record<string, number> = Object.create(null),
    models: Record<string, number> = Object.create(null);
  for (const m of report.models) {
    const n = sum(m.counts);
    agents[m.agent] = (agents[m.agent] || 0) + n;
    const model = m.model === 'Unknown model' ? local('Unknown model', 'Bilinmeyen model') : m.model;
    models[model] = (models[model] || 0) + n;
  }
  const days = Object.keys(report.days).sort();
  const available = totalMessages || total || report.handoffs?.total;
  if (!available) return { lang, aspect, period, slides };
  const none = local('No records', 'Kayıt yok');
  const byAgent = sorted(Object.fromEntries(Object.entries(report.hours).map(([k, v]) => [k, sum(v)])));
  const busiest = days.reduce((best, d) => report.days[d] > (report.days[best] ?? 0) ? d : best, '');
  const top = byAgent[0];
  const perDay = num(Math.round(totalMessages / Math.max(1, days.length)));
  cards(
    'messages', local('You sent', 'Gönderdiğin mesaj sayısı'),
    num(totalMessages),
    top?.n ? top.n === totalMessages ? local(
      'Every message went to ' + top.label + '.' + (days.length > 1 ? ' You averaged ' + perDay + ' per active day.' : ''),
      'Tüm mesajlarını ' + top.label + ' aldı.' + (days.length > 1 ? ' Aktif olduğun günlerde ortalama ' + perDay + ' mesaj gönderdin.' : ''),
    ) : local(
      top.label + ' was your first pick. It got ' + percent(top.n, totalMessages) + ' of your messages.',
      'İlk tercihin ' + top.label + ' oldu. Mesajlarının ' + percent(top.n, totalMessages) + ' kadarı ona gitti.',
    ) : local('No messages were recorded in this period.', 'Bu dönemde kayıtlı mesaj yok.'),
    'bars', byAgent,
  );
  const cache = categories[2] + categories[3];
  const usage = dailyTokenUsage(report, total);
  const rate = usage ? dailyRate(usage.average, lang) : '';
  const comparison = usage && compareTokens && !report.partial
    ? tokenComparison(usage.average, rate, lang) : undefined;
  const duration = usage && num(usage.days) + local(usage.days === 1 ? ' day' : ' days', ' gün');
  const tokens = cards(
    'tokens', local('Your conversations used', 'Sohbetlerinde kullandığın token'),
    usage ? short(total) : none,
    usage ? [
      num(total) + local(' tokens', ' token'), duration, !comparison && rate,
      cache && percent(cache, total) + local(' cache', ' önbellek'),
    ].filter(Boolean).join(' · ') : local('No token usage was recorded.', 'Token kullanımı kaydedilmedi.'),
    'bars',
    categories.map((n, i) => ({
      label: [local('Input', 'Girdi'), local('Output', 'Çıktı'), local('Cache read', 'Önbellekten okuma'),
        local('Cache write', 'Önbelleğe yazma')][i],
      n, display: short(n),
    })),
  );
  if (tokens && comparison) tokens.comparison = comparison;
  const leaders = sorted(models);
  cards(
    'models', local('Your most-used model', 'En çok kullandığın model'),
    leaders[0]?.label || none,
    total ? leaders.length === 1 ? local(
      'You stuck with one model for all ' + num(total) + ' recorded tokens.',
      'Kaydedilen ' + num(total) + ' tokenın tamamında aynı modeli kullandın.',
    ) : local(
      'You tried ' + num(leaders.length) + ' models. This one handled ' + percent(leaders[0].n, total) + ' of your tokens.',
      num(leaders.length) + ' model arasında tokenlarının ' + percent(leaders[0].n, total) + ' kadarı bu modele aitti.',
    ) : local('No model usage was recorded.', 'Model kullanımı kaydedilmedi.'),
    'bars', leaders.slice(0, 5),
  );
  const peak = hours.indexOf(Math.max(...hours));
  const hourLabel = String(peak).padStart(2, '0');
  const rhythm = peak < 5 || peak >= 22 ? local('Night owl', 'Gece kuşu')
    : peak < 9 ? local('Early bird', 'Erkenci kuş')
    : peak < 12 ? local('Morning coder', 'Sabah insanı')
    : peak < 17 ? local('Afternoon coder', 'Öğleden sonra')
    : local('Evening coder', 'Akşam insanı');
  cards(
    'rhythm', local('Your busiest hour', 'En yoğun saatin'),
    totalMessages ? hourLabel + ':00' : none,
    totalMessages ? local(
      'You sent ' + num(hours[peak]) + ' messages between ' + hourLabel + ':00 and ' + hourLabel + ':59, local time.',
      'Yerel saatle ' + hourLabel + ':00 ile ' + hourLabel + ':59 arasında ' + num(hours[peak]) + ' mesaj gönderdin.',
    ) : none,
    'hours', hours.map((n, i) => ({ label: String(i), n })),
  );
  const rankedChats = report.chats.map(c => ({
    ...identity(c),
    n: c.messages,
    display: num(c.messages),
  }));
  const lead = rankedChats[0];
  const known = lead && lead.icon !== 'chat';
  cards(
    'bubbles', local('You started or revisited', 'Yeni ve devam eden sohbetlerin'),
    num(report.chatCount) + ' ' + local(report.chatCount === 1 ? 'chat' : 'chats', 'sohbet'),
    lead ? local(
      (known ? 'Your busiest chat was with ' + lead.label + '. ' : '') +
        'You sent ' + lead.display + (lead.n === 1 ? ' message' : ' messages') + (known ? ' in that chat.' : ' in your busiest chat.'),
      (known ? 'En yoğun sohbetin ' + lead.label + ' ileydi. Bu sohbette ' : 'En yoğun sohbetinde ') +
        lead.display + ' mesaj gönderdin.',
    ) : none,
    'bubbles',
    rankedChats,
  );
  const network = report.handoffs;
  // Leave room for recognizable icons in the 400px illustration. Counts always
  // cover the entire period, including when we have to show a smaller sample.
  const panels = network?.nodes.slice(0, 160).map((n, i) => ({ ...identity(network.actors?.[i]), n, display: num(n) })) ?? [];
  const clipped = network && panels.length < network.panels;
  const busiestPanel = panels[0];
  const panelDetail = clipped
    ? local('Showing the busiest ' + num(panels.length) + '.', 'En yoğun ' + num(panels.length) + ' panel gösteriliyor.')
    : busiestPanel && busiestPanel.icon !== 'chat' && busiestPanel.n > 1
      ? local('Your busiest panel used ' + busiestPanel.label + ' and handled ' + busiestPanel.display + ' of those messages.',
        'En yoğun panelin ' + busiestPanel.label + ' kullanıyordu. Bu panelin gelen ve giden mesaj sayısı ' + busiestPanel.display + ' oldu.')
      : local('Bigger bubbles sent or received more messages.', 'Büyük balonlar daha çok mesaj alıp gönderdi.');
  cards(
    'handoffs', network?.total ? local('Messages between panels', 'Paneller arası mesaj sayısı') : local('How you worked', 'Nasıl çalıştın?'),
    network ? network.total ? num(network.total) : local('Solo run', 'Tek başına') : none,
    network?.total ? local(
      num(network.panels) + ' panels exchanged messages. ' + panelDetail,
      num(network.panels) + ' panel mesajlaştı. ' + panelDetail,
    ) : network ? local('You kept each conversation separate. No messages passed between panels.', 'Her sohbeti ayrı tuttun. Paneller arasında mesaj gönderilmedi.')
      : local('Panel history was unavailable.', 'Panel geçmişine erişilemedi.'),
    'flow',
    panels,
    network?.edges.filter(([a, b]) => a < panels.length && b < panels.length),
  );
  const priced = report.models.filter((m) => m.cost !== null);
  cards(
    'price', local('At standard API rates', 'Standart API fiyatlarıyla'),
    priced.length
      ? new Intl.NumberFormat(locale, {
          style: 'currency',
          currency: 'USD',
          maximumFractionDigits: 2,
        }).format(sum(priced.map((m) => m.cost!)))
      : none,
    local('Standard-rate estimate. Pricing covers ', 'Standart fiyat tahmini. Fiyatı bilinen token oranı ') +
      new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 }).format(
        total ? sum(priced.map((m) => sum(m.counts))) / total : 0,
      ) +
      '.',
  );
  const providerRows = sorted(agents);
  cards(
    'providers', local('Your go-to agent', 'En çok kullandığın ajan'),
    providerRows[0]?.label || none,
    local('Token usage by coding agent.', 'Kodlama ajanına göre token kullanımı.'),
    'bars',
    providerRows,
  );
  cards(
    'chats', local('Conversations you kept going', 'Sürdürdüğün sohbetler'),
    num(report.chatCount),
    local(
      'Each bar is a conversation, ordered by how many messages you sent.',
      'Her çubuk bir sohbeti gösteriyor. Sohbetler gönderdiğin mesaj sayısına göre sıralandı.',
    ),
    'bars',
    rankedChats.slice(0, 5),
  );
  let longest = 0,
    run = 0,
    streakEnd = 0,
    previous = -2;
  for (const [index, day] of days.entries()) {
    const current = Date.parse(day + 'T00:00:00Z') / 86400000;
    run = current === previous + 1 ? run + 1 : 1;
    if (run > longest) {
      longest = run;
      streakEnd = index;
    }
    previous = current;
  }
  cards(
    'streak', local('You kept it going for', 'Aralıksız çalıştığın süre'),
    num(longest) + ' ' + local(longest === 1 ? 'day' : 'days', 'gün'),
    longest > 1 ? local(
      'From ' + date(days[streakEnd + 1 - longest]) + ' to ' + date(days[streakEnd]) + ', you never missed a day.',
      date(days[streakEnd + 1 - longest]) + ' ile ' + date(days[streakEnd]) + ' arasında tek bir günü bile atlamadın.',
    ) : local(
      'Longest run of consecutive days with a message.',
      'Mesaj gönderdiğin en uzun kesintisiz gün serisi.',
    ),
  );
  cards(
    'prompt', local('One prompt, all these words', 'Tek bir istemde'),
    report.longest ? num(report.longest.words) + ' ' + local('words', 'kelime') : none,
    local(
      'The longest submitted prompt by character count, including pasted text.',
      'Yapıştırılan metin dahil, karakter sayısına göre en uzun istem.',
    ),
  );
  cards(
    'file', local('Your biggest conversation', 'En büyük sohbetin'),
    report.largest
      ? new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(report.largest.bytes / 1048576) +
          ' MiB'
      : none,
    local(
      'Full size of the largest transcript active in this period.',
      'Bu dönemde etkin olan en büyük sohbet dosyasının tam boyutu.',
    ),
  );
  cards(
    'replay', local('Counted only once', 'Yalnızca bir kez sayıldı'),
    short(report.replayed),
    local(
      'Codex tokens excluded from copied conversation turns.',
      'Kopyalanan Codex turlarından hariç tutulan tokenlar.',
    ),
  );
  // A single selected statistic doubles as a standalone share card. A longer
  // story gets bookends derived strictly from the sections the user selected.
  if (slides.length > 1) {
    const showDays = selection.includes('messages') && !!busiest;
    const first = slides[0];
    const intro: Slide = {
      id: 'intro', chart: 'mark', rows: [], title: local('Your coding story', 'Kodlama hikâyen'),
      headline: showDays ? local('You showed up on', 'Aktif olduğun süre') : local('Your story in', 'Hikâyenin uzunluğu'),
      value: showDays ? num(days.length) + ' ' + local(days.length === 1 ? 'day' : 'days', 'gün') :
        num(slides.length) + ' ' + local('chapters', 'bölüm'),
      detail: showDays ? local(
        date(busiest) + ' was your busiest day. You sent ' + num(report.days[busiest]) + (report.days[busiest] === 1 ? ' message.' : ' messages.'),
        'En yoğun günün ' + date(busiest) + ' oldu. O gün ' + num(report.days[busiest]) + ' mesaj gönderdin.',
      ) : local('First up, ', 'İlk bölüm, ') + first.title.toLocaleLowerCase(locale) + '.',
    };
    const hasHour = selection.includes('rhythm') && totalMessages > 0;
    const highlights = slides.filter(s => s.value !== none).slice(0, 4);
    const finale: Slide = {
      id: 'finale', chart: 'mark', title: local('Your highlights', 'Öne çıkanlar'),
      headline: hasHour ? local('Your coding style', 'Kodlama tarzın') : local('The highlights', 'Öne çıkanlar'),
      value: hasHour ? rhythm : local('That’s a wrap.', 'İşte hikâyen.'),
      detail: hasHour ? local('You were most active around ' + hourLabel + ':00.', 'En çok ' + hourLabel + ':00 civarında aktiftin.') :
        local('Your coding history, in a single frame.', 'Kodlama geçmişin tek karede.'),
      rows: highlights.map(s => ({ label: s.title, display: s.value, n: 0 })),
    };
    slides.unshift(intro);
    slides.push(finale);
  }
  return { lang, aspect, period, slides };
}
