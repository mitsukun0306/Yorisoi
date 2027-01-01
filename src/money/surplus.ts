import { FIXED_CATEGORIES, periodOf } from './plan.ts';
import type { PaydayRule } from './payday.ts';
import type { Payslip } from './payroll.ts';
import type { MoneyEntry } from './store.ts';

/**
 * 開発部に回せるお金（生活費を引いた月の余り）= 直前に終わった期間の、収入 − 固定費 − 生活費。
 * Yorisoi の外（ITOUCentral の料金提案）に渡す、ただ1つの数字。
 *
 * - 今の期間ではなく、終わった期間を使う。今の期間は、生活費がこれからいくら出ていくか分からないため。
 * - 収入は、毎月の分だけ（賞与と、収入に数えないものは除く）。数え方は「今日あと使えるお金」と同じ。
 * - 支出は、合計に数えるものすべて（固定費と、それ以外＝生活費）。ルールで合計に数えないとしたものと、自分の口座への振替は入れない。
 * - 記録が足りなくて確かな数字にならないときは、数字を作らず amount: null と理由を返す。
 * - 理由（reason）は外に出るので、金額・明細の中身・相手の名前を入れない。決まった文だけにする。
 */
export interface Surplus {
  /** 余り（円）。赤字ならマイナス。出せないときは null */
  amount: number | null;
  /** 対象の期間の最初の日と最後の日（YYYY-MM-DD） */
  from: string;
  to: string;
  /** 出せないときの理由（決まった文） */
  reason?: string;
}

export const SURPLUS_REASONS = {
  noIncome: '直前の期間に、収入の記録がありません',
  noExpense: '直前の期間に、支出の記録がありません',
  notClosed: '直前の期間の終わりまでの明細が、まだ読み込まれていません',
} as const;

/** アプリの画面（本人だけが見る）に出す内訳。外には渡さない。 */
export interface SurplusDetail extends Surplus {
  /** 数えた収入の合計 */
  income: number;
  /** 固定費（住まい・水道光熱・通信・サブスク）の合計 */
  fixed: number;
  /** 固定費以外の支出（生活費）の合計 */
  living: number;
  /** 支出のカテゴリ別合計（多い順） */
  byCategory: { category: string; amount: number }[];
  /** 金額の大きい支出（多い順に数件）。数え方がおかしいものを本人が見つけるため */
  largest: { date: string; amount: number; category: string; memo?: string }[];
  /** この期間の記録のうち、「確認が必要な取引」の件数 */
  issues: number;
}

type Input = { entries: MoneyEntry[]; payslips: Payslip[]; payday: PaydayRule | null; today: string };

const LARGEST = 5;

const dayBefore = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

export function surplusDetail(input: Input): SurplusDetail {
  const { entries, payslips, payday, today } = input;
  const current = periodOf(today, payday);
  const { from, to } = periodOf(dayBefore(current.from), payday);
  const within = (date: string) => date >= from && date <= to;

  const incomes = entries.filter((e) => e.type === 'income' && !e.excluded && e.category !== '賞与' && within(e.date));
  const slips = payslips.filter((s) => s.counted && s.kind !== 'bonus' && within(s.payDate));
  const expenses = entries.filter((e) => e.type === 'expense' && !e.excluded && within(e.date));

  const sum = (list: { amount: number }[]) => list.reduce((a, e) => a + e.amount, 0);
  const income = sum(incomes) + slips.reduce((a, s) => a + s.net, 0);
  const fixed = sum(expenses.filter((e) => FIXED_CATEGORIES.includes(e.category)));
  const living = sum(expenses) - fixed;
  const totals = new Map<string, number>();
  for (const e of expenses) totals.set(e.category, (totals.get(e.category) ?? 0) + e.amount);
  const byCategory = [...totals].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount);
  const largest = [...expenses]
    .sort((a, b) => b.amount - a.amount)
    .slice(0, LARGEST)
    .map((e) => ({ date: e.date, amount: e.amount, category: e.category, ...(e.memo ? { memo: e.memo } : {}) }));
  const issues = entries.filter((e) => e.issue !== undefined && within(e.date)).length;
  const detail = { from, to, income, fixed, living, byCategory, largest, issues };

  if (incomes.length + slips.length === 0) return { ...detail, amount: null, reason: SURPLUS_REASONS.noIncome };
  if (expenses.length === 0) return { ...detail, amount: null, reason: SURPLUS_REASONS.noExpense };
  // 期間の最後の日より後の記録が1件も無ければ、明細がまだ期間の途中までしか入っていないとみなす（支出が少なく見え、余りが多く出てしまう）
  if (!entries.some((e) => e.date >= to)) return { ...detail, amount: null, reason: SURPLUS_REASONS.notClosed };
  return { ...detail, amount: income - fixed - living };
}

/** 外に渡す形（金額・期間・理由だけ）。内訳はここで落とす。 */
export function lastClosedSurplus(input: Input): Surplus {
  const { amount, from, to, reason } = surplusDetail(input);
  return { amount, from, to, ...(reason ? { reason } : {}) };
}
