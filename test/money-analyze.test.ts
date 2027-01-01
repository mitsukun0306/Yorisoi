import { test } from 'node:test';
import assert from 'node:assert/strict';
import type Anthropic from '@anthropic-ai/sdk';
import { AnalyzeError, createClaudeAnalyzer, createClaudeRecategorizer, decodeText, splitStatementText, toCandidates } from '../src/money/analyze.ts';

const ctx = { categories: { expense: ['食費', 'その他'], income: ['給与', 'その他'] }, today: '2027-01-01' };

/** 決まった返事を返す偽のAI。受け取ったリクエストを calls に記録する。 */
function fakeClient(replies: { text: string; stop_reason?: string }[]) {
  const calls: Record<string, any>[] = [];
  const client = {
    beta: {
      messages: {
        stream(params: Record<string, any>) {
          calls.push(params);
          const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
          return { finalMessage: async () => ({ stop_reason: reply.stop_reason ?? 'end_turn', content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: reply.text }] }) };
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

const reply = (entries: unknown[], note = 'サンプル銀行の12月分です。') => ({ text: JSON.stringify({ entries, note }) });
const row = { date: '2026-12-30', type: 'expense', amount: 900, category: '食費', memo: 'ランチ' };

test('明細: CSVを文字として渡し、AIの返事を記録の候補にする', async () => {
  const { client, calls } = fakeClient([reply([row, { ...row, type: 'income', amount: 250000, category: '給与', memo: '' }])]);
  const analyze = createClaudeAnalyzer({ client });
  const r = await analyze({ name: 'meisai.csv', mime: 'text/csv', data: Buffer.from('日付,摘要,金額\n2026/12/30,ランチ,900\n') }, ctx);

  assert.deepEqual(r.candidates, [
    { type: 'expense', amount: 900, category: '食費', date: '2026-12-30', memo: 'ランチ' },
    { type: 'income', amount: 250000, category: '給与', date: '2026-12-30' },
  ]);
  assert.equal(r.note, 'サンプル銀行の12月分です。');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, 'claude-opus-5-6');
  assert.match(calls[0].messages[0].content[0].text, /ランチ,900/);
  assert.match(calls[0].system, /食費、その他/);
  assert.equal(calls[0].output_config.format.type, 'json_schema');
});

test('明細: PDFと画像は、ファイルそのものをAIに渡す', async () => {
  const { client, calls } = fakeClient([reply([row])]);
  const analyze = createClaudeAnalyzer({ client, model: 'claude-haiku-5-5' });
  await analyze({ name: 'card.pdf', mime: 'application/pdf', data: Buffer.from('%PDF-1.7') }, ctx);
  await analyze({ name: 'shot.png', mime: 'image/png', data: Buffer.from([1, 2, 3]) }, ctx);
  assert.equal(calls[0].model, 'claude-haiku-5-5');
  assert.equal(calls[0].messages[0].content[0].type, 'document');
  assert.equal(calls[0].messages[0].content[0].source.data, Buffer.from('%PDF-1.7').toString('base64'));
  assert.equal(calls[1].messages[0].content[0].type, 'image');
  assert.equal(calls[1].messages[0].content[0].source.media_type, 'image/png');
});

test('明細: Shift_JIS のCSVも読める', () => {
  // 「日付,金額」を Shift_JIS で書いたもの
  const sjis = Buffer.from([0x93, 0xfa, 0x95, 0x74, 0x2c, 0x8b, 0xe0, 0x8a, 0x7a]);
  assert.equal(decodeText(sjis), '日付,金額');
  assert.equal(decodeText(Buffer.from('\uFEFF日付,金額')), '日付,金額');
});

test('明細: 長いCSVは分けて解析し、どの行も1回ずつ渡す', async () => {
  const lines = ['日付,摘要,金額', ...Array.from({ length: 700 }, (_, i) => `2026/12/01,店${i + 1}番,100`)];
  const chunks = splitStatementText(lines.join('\r\n'));
  assert.equal(chunks.length, 3);
  for (let i = 1; i <= 700; i++) {
    const hits = chunks.filter((c) => c.split('【ここからが今回読み取る行').at(-1)!.includes(`店${i}番,`)).length;
    assert.equal(hits, 1, `店${i}番`);
  }
  assert.ok(chunks[1].includes('日付,摘要,金額'));

  const { client, calls } = fakeClient([reply([row], '1つ目'), reply([row, row], '2つ目'), reply([])]);
  const r = await createClaudeAnalyzer({ client })({ name: 'long.csv', mime: 'text/csv', data: Buffer.from(lines.join('\n')) }, ctx);
  assert.equal(calls.length, 3);
  assert.equal(r.candidates.length, 3);
  assert.equal(r.note, '1つ目');
});

test('明細: AIの返事のうち、日付や金額がおかしいものは捨てて数える', () => {
  const r = toCandidates({ entries: [row, { ...row, amount: -5 }, { ...row, date: '12/30' }, { ...row, category: '' }, 'x'], note: 'n' });
  assert.equal(r.candidates.length, 2);
  assert.equal(r.candidates[1].category, 'その他');
  assert.equal(r.dropped, 3);
});

test('明細: 読めない形式・空・大きすぎ・多すぎは、AIに送らずに断る', async () => {
  const { client, calls } = fakeClient([reply([row])]);
  const analyze = createClaudeAnalyzer({ client });
  await assert.rejects(analyze({ name: 'a.xlsx', mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', data: Buffer.from('x') }, ctx), AnalyzeError);
  await assert.rejects(analyze({ name: 'a.heic', mime: 'image/heic', data: Buffer.from('x') }, ctx), AnalyzeError);
  await assert.rejects(analyze({ name: 'a.csv', mime: 'text/csv', data: Buffer.alloc(0) }, ctx), AnalyzeError);
  await assert.rejects(analyze({ name: 'a.csv', mime: 'text/csv', data: Buffer.alloc(10 * 1024 * 1024 + 1, 'a') }, ctx), AnalyzeError);
  await assert.rejects(analyze({ name: 'a.csv', mime: 'text/csv', data: Buffer.from('a,1\n'.repeat(6001)) }, ctx), /行数が多すぎます/);
  assert.equal(calls.length, 0);
});

test('明細: 途中で切れた返事や、断られた返事は記録の候補にしない', async () => {
  for (const stop_reason of ['max_tokens', 'refusal', 'schema_enforcement_failed']) {
    const { client } = fakeClient([{ text: JSON.stringify({ entries: [row], note: '' }), stop_reason }]);
    await assert.rejects(createClaudeAnalyzer({ client })({ name: 'a.csv', mime: 'text/csv', data: Buffer.from('a,1') }, ctx), AnalyzeError, stop_reason);
  }
  const { client } = fakeClient([{ text: '{こわれた' }]);
  await assert.rejects(createClaudeAnalyzer({ client })({ name: 'a.csv', mime: 'text/csv', data: Buffer.from('a,1') }, ctx), AnalyzeError);
});

test('付け直し: 番号つきの一覧を渡し、返ってきた番号どおりにカテゴリを戻す（分割にも対応）', async () => {
  const items = Array.from({ length: 450 }, (_, i) => ({ type: 'expense' as const, amount: 100 + i, memo: `店${i + 1}番\n改行つき`, category: 'その他' }));
  const { client, calls } = fakeClient([
    { text: JSON.stringify({ results: [{ no: 1, category: '食費' }, { no: 300, category: ' 食費 ' }, { no: 301, category: '範囲外' }, { no: 0, category: 'x' }, { no: 'a', category: 'x' }] }) },
    { text: JSON.stringify({ results: [{ no: 150, category: '食費' }] }) },
  ]);
  const out = await createClaudeRecategorizer({ client })(items, ctx);
  assert.equal(calls.length, 2);
  assert.equal(out.length, 450);
  assert.deepEqual([out[0], out[1], out[299], out[300], out[449]], ['食費', undefined, '食費', undefined, '食費']);
  const sent = calls[0].messages[0].content[0].text as string;
  assert.match(sent, /^1 \/ expense \/ 100 \/ 店1番 改行つき \/ その他$/m);
  assert.ok(!sent.includes('店301番'));
  assert.match(calls[0].system, /食費、その他/);
});

test('付け直し: 多すぎる件数は、AIに送らずに断る', async () => {
  const { client, calls } = fakeClient([{ text: '{}' }]);
  const items = Array.from({ length: 6001 }, () => ({ type: 'expense' as const, amount: 1, memo: 'a', category: 'その他' }));
  await assert.rejects(createClaudeRecategorizer({ client })(items, ctx), AnalyzeError);
  assert.equal(calls.length, 0);
});

test('解析: 給与明細・源泉徴収票は取引の候補に入れず、別に受け取る。個人番号のような長い数字は残さない', () => {
  const r = toCandidates({
    entries: [],
    payslips: [
      { kind: 'bonus', payDate: '2026-12-10', gross: 500000, net: 400000, deductions: [{ name: '所得税', amount: 40000 }, { name: '社会保険 123456789012', amount: 60000 }, { name: '', amount: 5 }], payer: '' },
      { kind: 'salary', payDate: '', issueDate: '2026-12-20', forMonth: '2026-12', gross: 300000, net: 240000, deductions: [], payer: '' }, // 支給日が無くても捨てない
      { kind: 'salary', payDate: '2026-12-25', gross: 0, net: 0, deductions: [], payer: '' }, // 金額がおかしいものは捨てる
    ],
    withholdings: [{ year: 2026, payment: 4200000, afterDeduction: -1, withholdingTax: 82000, socialInsurance: 610000, payer: 'サンプル株式会社' }],
    note: '給与明細です。番号 1234 5678 9012 が書かれています。',
  });
  assert.equal(r.candidates.length, 0);
  assert.equal(r.dropped, 1);
  assert.deepEqual(r.payslips, [
    { kind: 'bonus', gross: 500000, net: 400000, deductions: [{ name: '所得税', amount: 40000 }, { name: '社会保険', amount: 60000 }], payDate: '2026-12-10' },
    // 発行日は参考として持つだけで、支給日にはしない
    { kind: 'salary', gross: 300000, net: 240000, deductions: [], issueDate: '2026-12-20', forMonth: '2026-12' },
  ]);
  assert.deepEqual(r.withholdings, [{ year: 2026, payment: 4200000, withholdingTax: 82000, socialInsurance: 610000, payer: 'サンプル株式会社' }]);
  assert.equal(/\d{4}/.test(r.note), false);
  // 以前の形の返事（給与明細の項目が無い）もそのまま読める
  assert.deepEqual(toCandidates({ entries: [], note: '' }).payslips, []);
});
