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
  chats: { agent: string; messages: number }[];
  chatCount: number;
  largest: { agent: string; bytes: number } | null;
  longest: { agent: string; chars: number; words: number } | null;
  replayed: number;
  partial: boolean;
  handoffs: { total: number; panels: number; nodes: number[]; edges: number[][] } | null;
}
export type Chart = 'bars' | 'hours' | 'bubbles' | 'flow' | 'mark';
export interface Slide {
  title: string;
  value: string;
  detail: string;
  chart: Chart;
  rows: { label: string; n: number; display?: string }[];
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
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);
export function makeStory(report: Report, selection: Section[], lang: Language, aspect: Aspect): Story {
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
  const cards = (
    id: Section,
    value: string,
    detail: string,
    chart: Chart = 'mark',
    rows: Slide['rows'] = [],
    edges?: number[][],
  ) => {
    if (!selection.includes(id)) return;
    const meta = sections.find((s) => s[0] === id)!;
    slides.push({ title: meta[lang === 'en' ? 1 : 2], value, detail, chart, rows, edges });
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
  cards(
    'messages',
    num(totalMessages),
    local('Messages you sent across your coding agents.', 'Kodlama ajanlarına gönderdiğin mesajlar.'),
    'bars',
    sorted(Object.fromEntries(Object.entries(report.hours).map(([k, v]) => [k, sum(v)]))),
  );
  cards(
    'tokens',
    short(total),
    local(
      num(total) + ' tokens across input, output and cache.',
      num(total) + ' token: girdi, çıktı ve önbellek.',
    ),
    'bars',
    categories.map((n, i) => ({
      label: [
        local('Input', 'Girdi'),
        local('Output', 'Çıktı'),
        local('Cache read', 'Önbellekten okuma'),
        local('Cache write', 'Önbelleğe yazma'),
      ][i],
      n,
      display: short(n),
    })),
  );
  const leaders = sorted(models);
  cards(
    'models',
    leaders[0]?.label || none,
    local('Models ranked by recorded token volume.', 'Modeller kaydedilen token sayısına göre sıralandı.'),
    'bars',
    leaders.slice(0, 5),
  );
  const peak = hours.indexOf(Math.max(...hours));
  cards(
    'rhythm',
    totalMessages ? String(peak).padStart(2, '0') + ':00' : none,
    local(
      'Your busiest local hour by messages sent.',
      'Gönderdiğin mesajlara göre yerel saatte en yoğun saatin.',
    ),
    'hours',
    hours.map((n, i) => ({ label: String(i), n })),
  );
  const rankedChats = report.chats.map((c, i) => ({
    label: '#' + String(i + 1).padStart(2, '0'),
    n: c.messages,
    display: num(c.messages),
  }));
  cards(
    'bubbles',
    num(report.chatCount) + ' ' + local('chats', 'sohbet'),
    local(
      'Up to 12 chats. Bubble area reflects messages you sent.',
      'En fazla 12 sohbet. Balon alanı gönderdiğin mesaj sayısını gösterir.',
    ),
    'bubbles',
    rankedChats,
  );
  const network = report.handoffs;
  cards(
    'handoffs',
    network ? num(network.total) : none,
    local(
      'TesaWorks handoffs. Arrows show direction among the busiest panels.',
      'TesaWorks aktarımları. Oklar en yoğun paneller arasındaki yönü gösterir.',
    ),
    'flow',
    network?.nodes.map((n, i) => ({ label: '#' + String(i + 1).padStart(2, '0'), n })) || [],
    network?.edges,
  );
  const priced = report.models.filter((m) => m.cost !== null);
  cards(
    'price',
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
    'providers',
    providerRows[0]?.label || none,
    local('Token usage by coding agent.', 'Kodlama ajanına göre token kullanımı.'),
    'bars',
    providerRows,
  );
  cards(
    'chats',
    num(report.chatCount),
    local(
      'Top chats by human messages. Labels match the bubble view.',
      'Kullanıcı mesajına göre en yoğun sohbetler. Numaralar balonlarla eşleşir.',
    ),
    'bars',
    rankedChats.slice(0, 5),
  );
  let longest = 0,
    run = 0,
    previous = -2;
  for (const day of days) {
    const current = Date.parse(day + 'T00:00:00Z') / 86400000;
    run = current === previous + 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
    previous = current;
  }
  cards(
    'streak',
    num(longest) + ' ' + local(longest === 1 ? 'day' : 'days', 'gün'),
    local(
      'Longest run of consecutive days with a message.',
      'Mesaj gönderdiğin en uzun kesintisiz gün serisi.',
    ),
  );
  cards(
    'prompt',
    report.longest ? num(report.longest.words) + ' ' + local('words', 'kelime') : none,
    local(
      'The longest submitted prompt by character count, including pasted text.',
      'Yapıştırılan metin dahil, karakter sayısına göre en uzun istem.',
    ),
  );
  cards(
    'file',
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
    'replay',
    short(report.replayed),
    local(
      'Codex tokens excluded from copied conversation turns.',
      'Kopyalanan Codex turlarından hariç tutulan tokenlar.',
    ),
  );
  return { lang, aspect, period, slides };
}
