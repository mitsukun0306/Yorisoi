import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MoneyInputError, MoneyStore } from '../src/money/store.ts';
import { tempFile } from './helpers.ts';

const lunch = { type: 'expense', amount: 900, category: '食費', date: '2026-12-30', memo: '昼ごはん' };

test('お金: 記録して保存し、読み直しても残っている', async () => {
  const path = await tempFile('money.json');
  const store = new MoneyStore(path);
  await store.load();
  const e = store.add(lunch);
  store.setMonthlyBudget(100000);
  await store.save();

  const again = new MoneyStore(path);
  await again.load();
  assert.deepEqual(again.get(e.id), e);
  assert.equal(again.monthlyBudget, 100000);
});

test('お金: 月ごとに集計する（収入・支出・収支・カテゴリ別）', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  store.add(lunch);
  store.add({ ...lunch, amount: 1100, date: '2026-12-31' });
  store.add({ type: 'expense', amount: 5000, category: '交通', date: '2026-12-01' });
  store.add({ type: 'income', amount: 250000, category: '給与', date: '2026-12-25' });
  store.add({ type: 'expense', amount: 7777, category: '食費', date: '2026-11-30' }); // 別の月

  const s = store.summary('2026-12');
  assert.equal(s.income, 250000);
  assert.equal(s.expense, 7000);
  assert.equal(s.balance, 243000);
  assert.deepEqual(s.expenseByCategory, [{ category: '交通', amount: 5000 }, { category: '食費', amount: 2000 }]);
  assert.deepEqual(store.list('2026-12').map((e) => e.date), ['2026-12-31', '2026-12-30', '2026-12-25', '2026-12-01']);
  assert.equal(store.summary('2026-10').balance, 0);
  assert.deepEqual(store.categories('expense'), ['食費', '交通']);
});

test('お金: 直す・削除する', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const e = store.add(lunch);
  const updated = store.update(e.id, { ...lunch, amount: 1200 });
  assert.equal(updated?.amount, 1200);
  assert.equal(updated?.createdAt, e.createdAt);
  assert.equal(store.update('nope', lunch), undefined);
  assert.equal(store.remove(e.id), true);
  assert.equal(store.remove(e.id), false);
  assert.equal(store.list('2026-12').length, 0);
});

test('お金: おかしな入力は受け付けない', async () => {
  const store = new MoneyStore(await tempFile('money.json'));
  const bad = [
    { ...lunch, amount: 0 },
    { ...lunch, amount: -5 },
    { ...lunch, amount: 1.5 },
    { ...lunch, amount: '900' },
    { ...lunch, type: 'other' },
    { ...lunch, category: '  ' },
    { ...lunch, category: 'あ'.repeat(31) },
    { ...lunch, date: '2026-02-30' },
    { ...lunch, date: '2026/12/30' },
    { ...lunch, memo: 'あ'.repeat(201) },
  ];
  for (const input of bad) assert.throws(() => store.add(input), MoneyInputError, JSON.stringify(input));
  assert.throws(() => store.setMonthlyBudget(0), MoneyInputError);
  store.setMonthlyBudget(null);
  assert.equal(store.monthlyBudget, null);
});

test('お金: 続けて保存しても、ファイルが壊れない', async () => {
  const path = await tempFile('money.json');
  const store = new MoneyStore(path);
  const saves = [];
  for (let i = 1; i <= 20; i++) {
    store.add({ ...lunch, amount: i });
    saves.push(store.save());
  }
  await Promise.all(saves);
  const saved = JSON.parse(await readFile(path, 'utf8'));
  assert.equal(Object.keys(saved.entries).length, 20);
});

test('お金: 壊れたファイルは空で上書きせず、エラーにする', async () => {
  const path = await tempFile('money.json');
  const { writeFile } = await import('node:fs/promises');
  await writeFile(path, '{こわれている');
  await assert.rejects(new MoneyStore(path).load());
});
