import { periodOf } from './plan.ts';
import type { PaydayRule } from './payday.ts';
import type { Payslip } from './payroll.ts';
import type { MoneyEntry } from './store.ts';

/**
 * 「生活費を引いた月の余り」= 直前に締まった期間の、収入 − 支出（固定費と生活費）。
 * Yorisoi の外（ITOUCentral の料金提案）に渡す、ただ1つの数字。
 *
 * - 今の期間ではなく、終わった期間を使う。今の期間の見込みは、あとから支出が増えて減るため。
 * - 収入は、毎月の分だけ（賞与と、収入に数えないものは除く）。数え方は「今日あと使えるお金」と同じ。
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

const dayBefore = (date: string) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
};

export function lastClosedSurplus(input: { entries: MoneyEntry[]; payslips: Payslip[]; payday: PaydayRule | null; today: string }): Surplus {
  const { entries, payslips, payday, today } = input;
  const current = periodOf(today, payday);
  const { from, to } = periodOf(dayBefore(current.from), payday);
  const within = (date: string) => date >= from && date <= to;

  const incomes = entries.filter((e) => e.type === 'income' && !e.excluded && e.category !== '賞与' && within(e.date));
  const slips = payslips.filter((s) => s.counted && s.kind !== 'bonus' && within(s.payDate));
  const expenses = entries.filter((e) => e.type === 'expense' && !e.excluded && within(e.date));

  if (incomes.length + slips.length === 0) return { amount: null, from, to, reason: SURPLUS_REASONS.noIncome };
  if (expenses.length === 0) return { amount: null, from, to, reason: SURPLUS_REASONS.noExpense };
  // 期間の最後の日より後の記録が1件も無ければ、明細がまだ期間の途中までしか入っていないとみなす（支出が少なく見え、余りが多く出てしまう）
  if (!entries.some((e) => e.date >= to)) return { amount: null, from, to, reason: SURPLUS_REASONS.notClosed };

  const sum = (list: { amount: number }[]) => list.reduce((a, e) => a + e.amount, 0);
  const income = sum(incomes) + slips.reduce((a, s) => a + s.net, 0);
  return { amount: income - sum(expenses), from, to };
}
