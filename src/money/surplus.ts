import { FIXED_CATEGORIES, spendingPlan } from './plan.ts';
import type { PaydayRule } from './payday.ts';
import type { Payslip } from './payroll.ts';
import type { MoneyEntry } from './store.ts';

/**
 * 開発部に回せるお金 = 「期間の終わりまでに使える残り」 − これからの生活費の予想。
 * Yorisoi の外（ITOUCentral の料金提案）に渡す、ただ1つの数字。
 *
 * - 「期間の終わりまでに使える残り」は、「今日あと使えるお金」の画面と同じ値をそのまま使う（`plan.ts` の periodLeft。本人の指定）。
 *   収入（または本人が決めた予算）から、固定費（払った分とこれから払う見込み）と、この期間にもう使った額を引いたもの。
 * - これからの生活費（固定費以外の支出）は、まだ使っていないので、予想するしかない:
 *     本人が1期間の額を決めていれば、その額からもう使った分を引いた残り。
 *     決めていなければ、記録がまだ無い残りの日数 × 1日あたりの平均。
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
  /** 「期間の終わりまでに使える残り」（画面と同じ値）。出せないときは null */
  periodLeft: number | null;
  /** 生活費: この期間にもう使った額（periodLeft からは引き済み） */
  livingSpent: number;
  /** これからの生活費の予想。出せないときは null */
  livingAhead: number | null;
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

type Input = { entries: MoneyEntry[]; payslips: Payslip[]; payday: PaydayRule | null; manualBudget: number | null; today: string; startMonth: string; manualLiving: number | null };

const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

export function surplusDetail(input: Input): SurplusDetail {
  const { entries, today, startMonth, manualLiving } = input;
  // 画面の「今日あと使えるお金」と同じ計算をそのまま使う（数字が食い違わないように）
  const p = spendingPlan({ entries, payslips: input.payslips, payday: input.payday, today, manualBudget: input.manualBudget });
  const { from, to, periodLeft } = p;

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

  let livingAhead: number | null = null;
  let livingSource: SurplusDetail['livingSource'] = 'none';
  if (manualLiving !== null) {
    livingAhead = Math.max(0, manualLiving - p.spent);
    livingSource = 'manual';
  } else if (daily !== null) {
    livingAhead = daily * daysToEstimate;
    livingSource = 'average';
  }

  const detail = { from, to, periodLeft, livingSpent: p.spent, livingAhead, livingSource, startMonth, daily, sampleFrom, sampleTo, sampleDays, daysToEstimate };
  if (periodLeft === null) return { ...detail, amount: null, reason: SURPLUS_REASONS.noIncome };
  if (livingAhead === null) return { ...detail, amount: null, reason: SURPLUS_REASONS.noSample };
  return { ...detail, amount: periodLeft - livingAhead };
}

/** 外に渡す形（金額・期間・理由だけ）。内訳はここで落とす。 */
export function currentSurplus(input: Input): Surplus {
  const { amount, from, to, reason } = surplusDetail(input);
  return { amount, from, to, ...(reason ? { reason } : {}) };
}
