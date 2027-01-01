import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MoneyInputError, MoneyStore } from '../src/money/store.ts';
import { SURPLUS_REASONS } from '../src/money/surplus.ts';
import { tempFile } from './helpers.ts';

// 金額・名前はすべて架空
const row = (type: 'income' | 'expense', amount: number, category: string, date: string, memo = 'サンプル') => ({ type, amount, category, date, memo });

async function sample() {
  const store = new MoneyStore(await tempFile('money.json'));
  store.setPayday({ day: 25, shift: 'before', month: 'same' });
  store.addMany([
    // 起点（2026年12月）より前の支出は、どれだけ多くても生活費の予想に使わない
    row('income', 200000, '給与', '2026-11-25'),
    row('expense', 400000, '食費', '2026-11-28'),
    row('expense', 60000, '住まい', '2026-11-27'),
    // 12/1〜12/24: 生活費 48,000
    row('expense', 48000, '食費', '2026-12-10'),
    // 今の期間（12/25〜1/24）
    row('income', 208000, '給与', '2026-12-25'),
    row('expense', 5000, '通信', '2026-12-27'),
    row('expense', 14000, '食費', '2026-12-31'),
  ]);
  return store;
}

test('開発部に回せるお金: 画面の「期間の終わりまでに使える残り」 − これからの生活費の予想（残りの日数 × 起点からの1日平均）', async () => {
  const store = await sample();
  const d = store.surplusDetail('2027-01-01');
  // 平均: 12/1〜12/31 の31日で 62,000 → 1日 2,000。記録は 12/31 までなので、残り 1/1〜1/24 の24日を見込む
  assert.deepEqual([d.sampleFrom, d.sampleTo, d.sampleDays, d.daily, d.daysToEstimate], ['2026-12-01', '2026-12-31', 31, 2000, 24]);
  // 使える残り = 208,000 − 固定費 65,000 − 使った 14,000。画面の数字と同じ
  assert.equal(store.plan('2027-01-01').periodLeft, 129000);
  assert.deepEqual([d.periodLeft, d.livingSpent, d.livingAhead, d.livingSource], [129000, 14000, 48000, 'average']);
  assert.equal(d.amount, 129000 - 48000);
  assert.deepEqual(store.surplus('2027-01-01'), { amount: 81000, from: '2026-12-25', to: '2027-01-24' });
  // 予算を手で決めていれば、画面の「使える残り」がその額から出るので、ここも同じになる
  store.setMonthlyBudget(150000);
  assert.equal(store.plan('2027-01-01').periodLeft, 71000);
  assert.equal(store.surplus('2027-01-01').amount, 71000 - 48000);
});

test('開発部に回せるお金: 生活費の予想は自分で決められる。すでにそれより多く使っていれば、使った額にする。自動に戻せる', async () => {
  const store = await sample();
  store.setLivingEstimate(50000);
  let d = store.surplusDetail('2027-01-01');
  assert.deepEqual([d.livingAhead, d.livingSource, d.amount], [36000, 'manual', 93000]);
  store.setLivingEstimate(10000);
  d = store.surplusDetail('2027-01-01');
  assert.deepEqual([d.livingAhead, d.amount], [0, 129000]);
  assert.throws(() => store.setLivingEstimate(-1), MoneyInputError);
  store.setLivingEstimate(null);
  assert.equal(store.surplus('2027-01-01').amount, 81000);
});

test('開発部に回せるお金: 平均の起点の月は変えられる。保存して読み直しても残る', async () => {
  const store = await sample();
  store.setSurplusStart('2026-11');
  // 11/1〜12/31 の61日で 462,000 → 1日 7,574（切り上げ）
  const d = store.surplusDetail('2027-01-01');
  assert.deepEqual([d.sampleDays, d.daily], [61, 7574]);
  assert.equal(d.amount, 208000 - 65000 - 14000 - 7574 * 24);
  assert.throws(() => store.setSurplusStart('2027-13'), MoneyInputError);
  store.setLivingEstimate(70000);
  await store.save();
  const again = new MoneyStore((store as unknown as { path: string }).path);
  await again.load();
  assert.deepEqual([again.surplusStart, again.livingEstimate], ['2026-11', 70000]);
});

test('開発部に回せるお金: 合計に数えない出金と、自分の口座への振替は、生活費にも平均にも入れない', async () => {
  const store = await sample();
  store.addRule({ keywords: ['サンプル開発部'], category: '開発部', applies: 'expense', exclude: true });
  store.addAccount({ name: 'サンプルペイ', keywords: ['サンプルペイ'] });
  store.addMany([row('expense', 90000, 'その他', '2026-12-28', 'サンプル開発部 報酬'), row('expense', 20000, 'その他', '2026-12-29', 'サンプルペイ チャージ')]);
  assert.equal(store.surplus('2027-01-01').amount, 81000);
});

test('開発部に回せるお金: 記録が足りないときは数字を作らず、決まった理由だけを返す', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.addMany([row('expense', 3000, '食費', '2026-12-03')]);
  assert.equal(store.surplus('2026-12-15').reason, SURPLUS_REASONS.noIncome);
  store.addMany([row('income', 200000, '給与', '2026-12-01')]);
  // 支出の記録が7日分に満たないうちは、平均を出さない
  assert.deepEqual(store.surplus('2026-12-15'), { amount: null, from: '2026-12-01', to: '2026-12-31', reason: SURPLUS_REASONS.noSample });
  // 自分で決めれば出せる
  store.setLivingEstimate(100000);
  assert.equal(store.surplus('2026-12-15').amount, 100000);
  store.setLivingEstimate(null);
  store.addMany([row('expense', 11000, '食費', '2026-12-07')]);
  // 7日で 14,000 → 1日 2,000。残り 12/8〜12/31 の24日
  assert.equal(store.surplus('2026-12-15').amount, 200000 - 14000 - 2000 * 24);
  for (const r of Object.values(SURPLUS_REASONS)) assert.doesNotMatch(r, /\d/);
  assert.deepEqual(Object.keys(store.surplus('2026-12-15')).sort(), ['amount', 'from', 'to']);
});
