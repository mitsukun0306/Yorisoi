import { spendingPlan } from './plan.ts';
import type { PaydayRule } from './payday.ts';
import type { Payslip } from './payroll.ts';
import type { MoneyEntry } from './store.ts';

/**
 * 開発部に回せるお金 = 今の期間の、収入 − 固定費。
 * Yorisoi の外（ITOUCentral の料金提案）に渡す、ただ1つの数字。
 *
 * - 期間・収入・固定費は「今日あと使えるお金」と同じ数え方（`plan.ts`）。画面の数字と食い違わないようにする。
 *   収入は、この期間にもう入った額。まだなら、過去の期間のうち一番少ない額。賞与と、収入に数えないものは除く。
 *   固定費は、この期間にもう払った分と、これから払う見込みの両方。
 * - 生活費（固定費以外の支出）は引かない（本人の指定）。本人が手で決めた「使う予算」も使わない（収入ではないため）。
 * - 収入の記録が足りないときは、数字を作らず amount: null と理由を返す。
 * - 理由（reason）は外に出るので、金額・明細の中身・相手の名前を入れない。決まった文だけにする。
 */
export interface Surplus {
  /** 収入 − 固定費（円）。固定費のほうが多ければマイナス。出せないときは null */
  amount: number | null;
  /** 対象の期間の最初の日と最後の日（YYYY-MM-DD） */
  from: string;
  to: string;
  /** 出せないときの理由（決まった文） */
  reason?: string;
}

export const SURPLUS_REASONS = {
  noIncome: '収入の記録が足りません',
} as const;

/** アプリの画面（本人だけが見る）に出す内訳。外には渡さない。 */
export interface SurplusDetail extends Surplus {
  /** 数えた収入。出せないときは null */
  income: number | null;
  /** 収入の出どころ。income: この期間に入った額 / estimate: 過去の期間のうち一番少ない額 / none: 出せない */
  source: 'income' | 'estimate' | 'none';
  /** 固定費: もう払った額と、これから払う見込み額 */
  fixedPaid: number;
  fixedUpcoming: number;
}

type Input = { entries: MoneyEntry[]; payslips: Payslip[]; payday: PaydayRule | null; today: string };

export function surplusDetail(input: Input): SurplusDetail {
  const p = spendingPlan({ ...input, manualBudget: null });
  const { from, to, fixedPaid, fixedUpcoming } = p;
  if (p.budget === null || p.source === 'none' || p.source === 'manual') {
    return { amount: null, from, to, reason: SURPLUS_REASONS.noIncome, income: null, source: 'none', fixedPaid, fixedUpcoming };
  }
  return { amount: p.budget - fixedPaid - fixedUpcoming, from, to, income: p.budget, source: p.source, fixedPaid, fixedUpcoming };
}

/** 外に渡す形（金額・期間・理由だけ）。内訳はここで落とす。 */
export function currentSurplus(input: Input): Surplus {
  const { amount, from, to, reason } = surplusDetail(input);
  return { amount, from, to, ...(reason ? { reason } : {}) };
}
