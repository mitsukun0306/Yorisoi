import { FIXED_CATEGORIES, spendingPlan } from './plan.ts';
import type { PaydayRule } from './payday.ts';
import type { Payslip } from './payroll.ts';
import type { MoneyEntry } from './store.ts';

/**
 * 開発部に回せるお金 = 今の期間の、収入 − 固定費 − 生活費の予想。
 * Yorisoi の外（ITOUCentral の料金提案）に渡す、ただ1つの数字。
 *
 * - 期間・収入・固定費は「今日あと使えるお金」と同じ数え方（`plan.ts`）。固定費は、払った分とこれから払う見込みの両方。
 *   本人が手で決めた「使う予算」は、収入ではないので使わない。
 * - 生活費（固定費以外の支出）は、今の期間の分はまだ終わっていないので、予想するしかない:
 *     本人が1期間の額を決めていれば、その額（すでにそれより多く使っていれば、使った額）。
 *     決めていなければ、この期間にもう使った額 + 記録がまだ無い残りの日数 × 1日あたりの平均。
 *   1日あたりの平均は、起点の月（設定。初期値は DEFAULT_SURPLUS_START）の1日からの支出だけで出す。それより前の支出は参考にしない（本人の指定）。
 * - 前の期間までの赤字や黒字は持ち越さない。過去の記録は、生活費の予想にだけ使う（本人の指定）。
 * - 記録が足りなくて予想できないときは、数字を作らず amount: null と理由を返す。
 * - 理由（reason）は外に出るので、金額・明細の中身・相手の名前を入れない。決まった文だけにする。
 */
export interface Surplus {
  /** 収入 − 固定費 − 生活費の予想（円）。足りなければマイナス。出せないときは null */
  amount: number | null;
  /** 対象の期間の最初の日と最後の日（YYYY-MM-DD） */
  from: string;
  to: string;
  /** 出せないときの理由（決まった文） */
  reason?: string;
}

/** 生活費の平均を出すのに使う記録の、起点の月の初期値（本人の指定: 12月から新しく計算する） */
export const DEFAULT_SURPLUS_START = '2026-12';
/** 平均を出すのに必要な、記録のある日数（これより短いと、たまたまの出費に引きずられる） */
export const MIN_SAMPLE_DAYS = 7;

export const SURPLUS_REASONS = {
  noIncome: '収入の記録が足りません',
  noSample: '生活費を予想するための支出の記録が足りません',
} as const;

/** アプリの画面（本人だけが見る）に出す内訳。外には渡さない。 */
export interface SurplusDetail extends Surplus {
  /** 数えた収入。出せないときは null */
  income: number | null;
  /** 収入の出どころ。income: この期間に入った額 / estimate: 過去の期間のうち一番少ない額 / none: 出せない */
  incomeSource: 'income' | 'estimate' | 'none';
  /** 固定費: もう払った額と、これから払う見込み額 */
  fixedPaid: number;
  fixedUpcoming: number;
  /** 生活費: この期間にもう使った額 */
  livingSpent: number;
  /** 生活費の予想（期間の合計）。出せないときは null */
  living: number | null;
  /** 予想の出どころ。manual: 本人が決めた額 / average: 起点からの平均 / none: 出せない */
  livingSource: 'manual' | 'average' | 'none';
  /** 平均の元: 起点の月、1日あたりの額、元にした日数（from〜to）。平均を出せないときは daily が null */
  startMonth: string;
  daily: number | null;
  sampleFrom: string;
  sampleTo: string | null;
  sampleDays: number;
  /** 平均で見込んだ残りの日数（記録がまだ無い日から、期間の終わりまで） */
  daysToEstimate: number;
}

type Input = { entries: MoneyEntry[]; payslips: Payslip[]; payday: PaydayRule | null; today: string; startMonth: string; manualLiving: number | null };

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

export function surplusDetail(input: Input): SurplusDetail {
  const { entries, today, startMonth, manualLiving } = input;
  const p = spendingPlan({ entries, payslips: input.payslips, payday: input.payday, today, manualBudget: null });
  const { from, to, fixedPaid, fixedUpcoming } = p;

  // 生活費の1日あたりの平均。起点の月の1日から、支出の記録がある一番新しい日まで（今日より先の日付の記録は使わない）
  const sampleFrom = `${startMonth}-01`;
  const living = entries.filter((e) => e.type === 'expense' && !e.excluded && !FIXED_CATEGORIES.includes(e.category));
  const sample = living.filter((e) => e.date >= sampleFrom && e.date <= today);
  const sampleTo = sample.reduce<string | null>((a, e) => (a === null || e.date > a ? e.date : a), null);
  const sampleDays = sampleTo ? daysBetween(sampleFrom, sampleTo) + 1 : 0;
  const daily = sampleDays >= MIN_SAMPLE_DAYS ? Math.ceil(sample.reduce((a, e) => a + e.amount, 0) / sampleDays) : null;

  // この期間の、記録がまだ無い日数（記録のある一番新しい日の翌日から、期間の終わりまで）
  const recordedTo = sampleTo !== null && sampleTo >= from ? sampleTo : null;
  const daysToEstimate = recordedTo ? daysBetween(recordedTo, to) : daysBetween(from, to) + 1;

  let estimate: number | null = null;
  let livingSource: SurplusDetail['livingSource'] = 'none';
  if (manualLiving !== null) {
    estimate = Math.max(manualLiving, p.spent);
    livingSource = 'manual';
  } else if (daily !== null) {
    estimate = p.spent + daily * daysToEstimate;
    livingSource = 'average';
  }

  const income = p.source === 'income' || p.source === 'estimate' ? p.budget : null;
  const incomeSource: SurplusDetail['incomeSource'] = income === null ? 'none' : p.source === 'estimate' ? 'estimate' : 'income';
  const detail = { from, to, income, incomeSource, fixedPaid, fixedUpcoming, livingSpent: p.spent, living: estimate, livingSource, startMonth, daily, sampleFrom, sampleTo, sampleDays, daysToEstimate };

  if (income === null) return { ...detail, amount: null, reason: SURPLUS_REASONS.noIncome };
  if (estimate === null) return { ...detail, amount: null, reason: SURPLUS_REASONS.noSample };
  return { ...detail, amount: income - fixedPaid - fixedUpcoming - estimate };
}

/** 外に渡す形（金額・期間・理由だけ）。内訳はここで落とす。 */
export function currentSurplus(input: Input): Surplus {
  const { amount, from, to, reason } = surplusDetail(input);
  return { amount, from, to, ...(reason ? { reason } : {}) };
}
