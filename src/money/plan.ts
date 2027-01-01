import { paydayOf, type PaydayRule } from './payday.ts';
import type { Payslip } from './payroll.ts';
import type { MoneyEntry } from './store.ts';

/**
 * 「今日あといくら使えるか」の計算。
 * 期間は、給料日が決めてあれば「給料日から次の給料日の前日まで」、無ければ暦の1か月。
 * 予算は、手で決めてあればその額、無ければ過去の収入から低めに見積もる。
 * 毎月決まって出ていく費用（固定費）を先に取り置き、残りを残り日数で割る。
 */

/** 毎月ほぼ決まって出ていく費用のカテゴリ。1日あたりの計算からは外し、先に取り置く。 */
export const FIXED_CATEGORIES = ['住まい', '水道・光熱', '通信', 'サブスク'];

/** 収入の見込みと固定費の見込みに使う、過去の期間の数 */
const LOOK_BACK = 3;

export interface SpendingPlan {
  /** 期間の最初の日と最後の日（YYYY-MM-DD） */
  from: string;
  to: string;
  /** 期間が給料日で区切られているか（false なら暦の月） */
  byPayday: boolean;
  /**
   * 予算の出どころ。
   * manual: 本人が決めた額 / income: この期間にすでに入った収入 / estimate: 過去の期間の収入のうち一番少ない額 / none: 出せない
   */
  source: 'manual' | 'income' | 'estimate' | 'none';
  /** この期間に使ってよい合計（円）。source が none のときは null */
  budget: number | null;
  /** 見込みに使った過去の期間の数（source が estimate のとき） */
  basedOn: number;
  /** 固定費: この期間にもう払った額と、まだ払っていない見込み額 */
  fixedPaid: number;
  fixedUpcoming: number;
  /** 固定費以外で、この期間に使った額（今日の分を含む） */
  spent: number;
  /** 今日使った額（固定費以外） */
  spentToday: number;
  /** 今日を含む残り日数 */
  daysLeft: number;
  /** 今日1日の予算（昨日までの使い方を反映した額）。出せないときは null */
  daily: number | null;
  /** 今日あといくら使えるか（マイナスなら使いすぎ）。出せないときは null */
  todayLeft: number | null;
  /** 固定費を取り置いたあと、期間の終わりまでに使える残り（マイナスなら、このままだと足りない）。出せないときは null */
  periodLeft: number | null;
  /** 支出の記録がある一番新しい日（ここまでが反映済み）。記録が無ければ null */
  lastExpenseDate: string | null;
}

const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const addMonths = (month: string, n: number) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1)).toISOString().slice(0, 7);
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);

/** month（YYYY-MM）に始まる期間。 */
function periodStarting(month: string, rule: PaydayRule | null): { from: string; to: string } {
  if (!rule) return { from: `${month}-01`, to: addDays(`${addMonths(month, 1)}-01`, -1) };
  return { from: paydayOf(month, rule), to: addDays(paydayOf(addMonths(month, 1), rule), -1) };
}

/** date を含む期間と、その開始月。 */
export function periodOf(date: string, rule: PaydayRule | null): { from: string; to: string; month: string } {
  let month = date.slice(0, 7);
  if (rule && date < paydayOf(month, rule)) month = addMonths(month, -1);
  return { ...periodStarting(month, rule), month };
}

export function spendingPlan(input: { entries: MoneyEntry[]; payslips: Payslip[]; payday: PaydayRule | null; manualBudget: number | null; today: string }): SpendingPlan {
  const { entries, payslips, payday, manualBudget, today } = input;
  const current = periodOf(today, payday);
  const within = (date: string, p: { from: string; to: string }) => date >= p.from && date <= p.to;

  /** 毎月の見込みに入れる収入（賞与と、収入に数えないものは除く） */
  const regularIncome = (p: { from: string; to: string }) =>
    entries.filter((e) => e.type === 'income' && !e.excluded && e.category !== '賞与' && within(e.date, p)).reduce((a, e) => a + e.amount, 0) +
    payslips.filter((s) => s.counted && s.kind !== 'bonus' && within(s.payDate, p)).reduce((a, s) => a + s.net, 0);
  const expenses = (p: { from: string; to: string }) => entries.filter((e) => e.type === 'expense' && !e.excluded && within(e.date, p));
  const isFixed = (e: MoneyEntry) => FIXED_CATEGORIES.includes(e.category);

  const past = Array.from({ length: LOOK_BACK }, (_, i) => periodStarting(addMonths(current.month, -(i + 1)), payday));

  // 予算: 手で決めた額 → この期間にもう入った収入 → 過去の期間のうち一番少ない収入（平均だと、少ない月に足りなくなるため）
  let source: SpendingPlan['source'] = 'none';
  let budget: number | null = null;
  let basedOn = 0;
  const incomeNow = regularIncome(current);
  const pastIncomes = past.map(regularIncome).filter((v) => v > 0);
  if (manualBudget !== null) {
    source = 'manual';
    budget = manualBudget;
  } else if (incomeNow > 0) {
    source = 'income';
    budget = incomeNow;
  } else if (pastIncomes.length > 0) {
    source = 'estimate';
    budget = Math.min(...pastIncomes);
    basedOn = pastIncomes.length;
  }

  // 固定費: カテゴリごとに、過去の期間で一番多かった額を見込み、まだ払っていない分を取り置く
  const now = expenses(current);
  let fixedPaid = 0;
  let fixedUpcoming = 0;
  for (const category of FIXED_CATEGORIES) {
    const sum = (list: MoneyEntry[]) => list.filter((e) => e.category === category).reduce((a, e) => a + e.amount, 0);
    const paid = sum(now);
    const expected = Math.max(0, ...past.map((p) => sum(expenses(p))));
    fixedPaid += paid;
    fixedUpcoming += Math.max(0, expected - paid);
  }

  const variable = now.filter((e) => !isFixed(e));
  const spent = variable.reduce((a, e) => a + e.amount, 0);
  const spentToday = variable.filter((e) => e.date === today).reduce((a, e) => a + e.amount, 0);
  const daysLeft = daysBetween(today, current.to) + 1;
  const lastExpenseDate = entries.filter((e) => e.type === 'expense').reduce<string | null>((a, e) => (a === null || e.date > a ? e.date : a), null);

  const base = { from: current.from, to: current.to, byPayday: payday !== null, source, budget, basedOn, fixedPaid, fixedUpcoming, spent, spentToday, daysLeft, lastExpenseDate };
  if (budget === null) return { ...base, daily: null, todayLeft: null, periodLeft: null };

  const periodLeft = budget - fixedPaid - fixedUpcoming - spent;
  // 今日の予算は、今日使う前の残りを残り日数で割る。使いすぎた分は、翌日以降の予算が自動で減る
  const daily = Math.max(0, Math.floor((periodLeft + spentToday) / daysLeft));
  return { ...base, daily, todayLeft: daily - spentToday, periodLeft };
}
