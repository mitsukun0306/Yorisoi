import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MoneyStore } from '../src/money/store.ts';
import { periodOf } from '../src/money/plan.ts';
import { tempFile } from './helpers.ts';

// 金額・名前はすべて架空
const row = (type: 'income' | 'expense', amount: number, category: string, date: string) => ({ type, amount, category, date, memo: 'サンプル' });

test('予算: 期間は、給料日があれば給料日から次の給料日の前日まで。無ければ暦の1か月', () => {
  const rule = { day: 25, shift: 'before' as const, month: 'same' as const };
  assert.deepEqual(periodOf('2026-11-10', null), { from: '2026-11-01', to: '2026-11-30', month: '2026-11' });
  // 2026-10-25 は日曜 → 23日（金）が給料日。11月25日は水曜
  assert.deepEqual(periodOf('2026-11-10', rule), { from: '2026-10-23', to: '2026-11-24', month: '2026-10' });
  assert.deepEqual(periodOf('2026-10-23', rule).from, '2026-10-23');
  assert.deepEqual(periodOf('2026-10-22', rule), { from: '2026-09-25', to: '2026-10-22', month: '2026-09' });
  assert.deepEqual(periodOf('2026-12-31', rule), { from: '2026-12-25', to: '2027-01-24', month: '2026-12' });
});

test('予算: 収入の記録が無ければ、数字を作らず「出せない」と返す。手で決めれば出せる', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addMany([row('expense', 1000, '食費', '2026-11-05')]);
  let p = store.plan('2026-11-10');
  assert.deepEqual([p.source, p.budget, p.daily, p.todayLeft, p.periodLeft], ['none', null, null, null, null]);
  assert.equal(p.lastExpenseDate, '2026-11-05');
  store.setMonthlyBudget(61000);
  p = store.plan('2026-11-10');
  // 残り 60,000 を、今日を含む21日で割る
  assert.deepEqual([p.source, p.budget, p.daysLeft, p.daily, p.todayLeft, p.periodLeft], ['manual', 61000, 21, 2857, 2857, 60000]);
});

test('予算: 過去の収入から自動で出す。平均ではなく一番少ない期間に合わせ、仕送り・賞与・振替は数えない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addRule({ keywords: ['ヤマダタロウ'] });
  store.addMany([
    row('income', 200000, '給与', '2026-08-25'),
    row('income', 180000, '給与', '2026-09-25'),
    row('income', 210000, '給与', '2026-10-23'),
    row('income', 300000, '賞与', '2026-09-10'),
    { ...row('income', 50000, 'その他', '2026-09-12'), memo: 'ﾔﾏﾀﾞ ﾀﾛｳ' },
  ]);
  const p = store.plan('2026-11-10');
  assert.deepEqual([p.source, p.budget, p.basedOn, p.byPayday], ['estimate', 180000, 3, false]);
  // この期間に収入が入ったら、その実際の額を使う
  store.addMany([row('income', 190000, '給与', '2026-11-02')]);
  assert.deepEqual([store.plan('2026-11-10').source, store.plan('2026-11-10').budget], ['income', 190000]);
  // 手で決めた額は、自動の計算でも、更新（今の記録への反映）でも変わらない。自動に戻せる
  store.setMonthlyBudget(150000);
  store.reapplyRules();
  assert.deepEqual([store.plan('2026-11-10').source, store.plan('2026-11-10').budget], ['manual', 150000]);
  store.setMonthlyBudget(null);
  assert.equal(store.plan('2026-11-10').source, 'income');
});

test('予算: 銀行の明細が無い月は、給与明細の手取りを収入の見込みに使う', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.setPayday({ day: 25, shift: 'before', month: 'same' });
  store.addDocuments({ payslips: [{ kind: 'salary', payDate: '2026-10-23', gross: 250000, net: 200000, deductions: [{ name: '所得税', amount: 50000 }] }] });
  const p = store.plan('2026-11-10');
  assert.deepEqual([p.source, p.budget, p.from, p.to, p.byPayday], ['income', 200000, '2026-10-23', '2026-11-24', true]);
});

test('予算: 固定費は先に取り置き、残りを残り日数で割る。使いすぎは翌日からの予算に反映する', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.setMonthlyBudget(150000);
  store.addMany([
    // 過去の期間の固定費（多いほうを見込む）
    row('expense', 60000, '住まい', '2026-09-27'),
    row('expense', 62000, '住まい', '2026-10-27'),
    row('expense', 5000, '通信', '2026-10-05'),
    row('expense', 9000, '水道・光熱', '2026-08-15'),
    // 今の期間: 通信は多めに払い済み、住まいと水道・光熱はこれから
    row('expense', 6000, '通信', '2026-11-03'),
    row('expense', 20000, '食費', '2026-11-04'),
    { ...row('expense', 30000, 'その他', '2026-11-06'), memo: 'サンプルペイ チャージ' },
  ]);
  let p = store.plan('2026-11-10');
  assert.deepEqual([p.fixedPaid, p.fixedUpcoming, p.spent, p.spentToday], [6000, 71000, 50000, 0]);
  // 150,000 − 6,000 − 71,000 − 50,000 = 23,000 を21日で割る
  assert.deepEqual([p.periodLeft, p.daysLeft, p.daily, p.todayLeft], [23000, 21, 1095, 1095]);

  // 今日使うと「今日あといくら」が減る。今日の予算そのものは変わらない
  store.addMany([row('expense', 3000, '食費', '2026-11-10')]);
  p = store.plan('2026-11-10');
  assert.deepEqual([p.daily, p.spentToday, p.todayLeft, p.periodLeft], [1095, 3000, -1905, 20000]);
  // 翌日は、使いすぎた分だけ1日の予算が減る（20,000 ÷ 20日）
  p = store.plan('2026-11-11');
  assert.deepEqual([p.daily, p.todayLeft], [1000, 1000]);

  // 自分の口座あての振替は支出に数えないので、残りが戻る
  store.addAccount({ name: 'サンプルペイ' });
  store.reapplyRules();
  assert.equal(store.plan('2026-11-11').periodLeft, 50000);

  // 足りなくなったら、1日の予算は0にし、足りない額を返す
  store.addMany([row('expense', 70000, '医療', '2026-11-11')]);
  p = store.plan('2026-11-11');
  assert.deepEqual([p.periodLeft, p.daily, p.todayLeft], [-20000, 2500, -67500]);
  p = store.plan('2026-11-12');
  assert.deepEqual([p.periodLeft, p.daily, p.todayLeft], [-20000, 0, 0]);
  // 期間の最後の日は、残りをそのまま使える
  assert.equal(store.plan('2026-11-30').daysLeft, 1);
});

test('予算: その場で手入力した支出は、あとで読み込む明細の同じ支出（同じ金額、前後1日、メモは違ってよい）を二重の候補として見つける', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.add({ type: 'expense', amount: 1200, category: '食費', date: '2026-11-10', memo: '昼ごはん' });
  assert.equal(store.hasSimilar({ type: 'expense', amount: 1200, date: '2026-11-10' }), true);
  assert.equal(store.hasSimilar({ type: 'expense', amount: 1200, date: '2026-11-11' }), true); // 明細の日付が1日ずれていても候補にする
  assert.equal(store.hasSimilar({ type: 'expense', amount: 1200, date: '2026-11-12' }), false);
  assert.equal(store.hasSimilar({ type: 'expense', amount: 1201, date: '2026-11-10' }), false);
  // 明細どうしは、同じ日だけを候補にする（毎日同じ額の買い物を外しすぎないため）
  store.addMany([row('expense', 500, '食費', '2026-11-10')]);
  assert.equal(store.hasSimilar({ type: 'expense', amount: 500, date: '2026-11-10' }), true);
  assert.equal(store.hasSimilar({ type: 'expense', amount: 500, date: '2026-11-11' }), false);
});
