/**
 * 給料日の決まり（毎月◯日。休みの日に当たったら前か後の営業日にずらす）から、その月の支給日を求める。
 * 支給日が書かれていない給与明細で、確認画面に入れておく日付に使う（本人が確かめて直せる）。
 */

export interface PaydayRule {
  /** 毎月の何日か。31 は月末として扱う（30日までの月は、その月の最後の日） */
  day: number;
  /** 土日・祝日・銀行の休業日に当たったとき: 前の営業日 / 次の営業日 / ずらさない */
  shift: 'before' | 'after' | 'none';
  /** 「○月分」の給与が振り込まれるのは、その月（same）か、次の月（next）か */
  month: 'same' | 'next';
}

/** 「○月分」（YYYY-MM）の給与の支給日。 */
export function paydayForWorkMonth(forMonth: string, rule: PaydayRule): string {
  const [y, m] = forMonth.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + (rule.month === 'next' ? 1 : 0), 1));
  return paydayOf(d.toISOString().slice(0, 7), rule);
}

export function parsePaydayRule(input: unknown): PaydayRule | null {
  if (input === null || input === undefined) return null;
  const { day, shift, month } = input as Record<string, unknown>;
  if (typeof day !== 'number' || !Number.isInteger(day) || day < 1 || day > 31) throw new Error('給料日は1〜31の数字で入力してください');
  if (shift !== 'before' && shift !== 'after' && shift !== 'none') throw new Error('休みの日のずらし方を選んでください');
  if (month !== 'same' && month !== 'next') throw new Error('当月払いか翌月払いかを選んでください');
  return { day, shift, month };
}

const utc = (y: number, m: number, d: number) => new Date(Date.UTC(y, m - 1, d));
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** その月の第n月曜日 */
function nthMonday(y: number, m: number, n: number): number {
  const first = utc(y, m, 1).getUTCDay();
  return 1 + ((8 - first) % 7) + (n - 1) * 7;
}

/** 国民の祝日（振替休日・国民の休日を含む）。2022年以降の決まりで計算する。 */
export function holidaysOf(year: number): Set<string> {
  const spring = Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  const autumn = Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  const base: [number, number][] = [
    [1, 1],
    [1, nthMonday(year, 1, 2)],
    [2, 11],
    [2, 23],
    [3, spring],
    [4, 29],
    [5, 3],
    [5, 4],
    [5, 5],
    [7, nthMonday(year, 7, 3)],
    [8, 11],
    [9, nthMonday(year, 9, 3)],
    [9, autumn],
    [10, nthMonday(year, 10, 2)],
    [11, 3],
    [11, 23],
  ];
  const days = new Set(base.map(([m, d]) => iso(utc(year, m, d))));
  // 振替休日: 祝日が日曜なら、そのあとの最初の「祝日でない日」
  for (const [m, d] of base) {
    const date = utc(year, m, d);
    if (date.getUTCDay() !== 0) continue;
    const next = new Date(date);
    do next.setUTCDate(next.getUTCDate() + 1);
    while (days.has(iso(next)));
    days.add(iso(next));
  }
  // 国民の休日: 前の日と次の日がどちらも祝日の平日
  for (const day of [...days]) {
    const between = new Date(`${day}T00:00:00Z`);
    between.setUTCDate(between.getUTCDate() + 1);
    const after = new Date(between);
    after.setUTCDate(after.getUTCDate() + 1);
    if (!days.has(iso(between)) && days.has(iso(after)) && between.getUTCDay() !== 0) days.add(iso(between));
  }
  return days;
}

const cache = new Map<number, Set<string>>();

/** 銀行の営業日か（土日・祝日・12/31〜1/3 は休み）。 */
export function isBusinessDay(date: string): boolean {
  const d = new Date(`${date}T00:00:00Z`);
  const dow = d.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  const md = date.slice(5);
  if (md === '12-31' || md === '01-02' || md === '01-03') return false;
  const y = d.getUTCFullYear();
  if (!cache.has(y)) cache.set(y, holidaysOf(y));
  return !cache.get(y)!.has(date);
}

/** その月（YYYY-MM）の支給日（YYYY-MM-DD）。 */
export function paydayOf(month: string, rule: PaydayRule): string {
  const [y, m] = month.split('-').map(Number);
  const last = utc(y, m + 1, 0).getUTCDate();
  const d = utc(y, m, Math.min(rule.day, last));
  if (rule.shift !== 'none') {
    const step = rule.shift === 'before' ? -1 : 1;
    while (!isBusinessDay(iso(d))) d.setUTCDate(d.getUTCDate() + step);
  }
  return iso(d);
}
