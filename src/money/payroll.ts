import type { MoneyEntry } from './store.ts';

/**
 * 給与明細と源泉徴収票。
 * 保存するのは金額と日付、支払者の名前だけ。氏名・住所・個人番号（マイナンバー）は保存しない。
 * 給与明細そのものは収入に数えず、銀行の明細にある給与の入金と突き合わせる（二重に数えないため）。
 */

export interface Deduction {
  name: string;
  amount: number;
}

/** AIが読み取った、または画面から届いた給与明細1枚分。 */
export interface PayslipInput {
  /** 給与か賞与か */
  kind: 'salary' | 'bonus';
  /** 支給日（YYYY-MM-DD） */
  payDate: string;
  /** 総支給額（円） */
  gross: number;
  /** 差引支給額＝手取り（円） */
  net: number;
  /** 控除の内訳（所得税、住民税、健康保険など） */
  deductions: Deduction[];
  /** 支払者（会社）の名前 */
  payer?: string;
}

/**
 * 読み取った直後の給与明細（確認画面に出す候補）。
 * 支給日が明細に書かれていないことがあるので、そのときは payDate を持たず、本人に入れてもらう。
 */
export interface PayslipCandidate extends Omit<PayslipInput, 'payDate'> {
  payDate?: string;
  /** 明細の発行日（参考。支給日とは限らない） */
  issueDate?: string;
  /** 何年何月分か（YYYY-MM。参考） */
  forMonth?: string;
  /** true なら、payDate は明細に書かれていた日ではなく、給料日の設定から求めた日（本人に確かめてもらう） */
  payDateFromRule?: true;
  /** 手取りと同じ金額の入金が銀行の明細にある日（参考。支給日が無いときだけ） */
  depositDates?: string[];
}

/** 近い日に金額の違う給与の入金がある（どちらが正しいか分からないので、給与明細は収入に数えない） */
export type PayslipIssue = 'salary-amount-mismatch';

export interface Payslip extends PayslipInput {
  id: string;
  /** 突き合わせで見つかった、銀行の明細の入金 */
  entryId?: string;
  issue?: PayslipIssue;
  /** true なら、この給与明細の手取りを収入に数える（銀行の明細に入金が無い月。入金が見つかれば外れる） */
  counted?: true;
  createdAt: string;
}

/** 源泉徴収票1枚分（1年分のまとめ）。月の収入には足さない。 */
export interface WithholdingInput {
  /** 何年分か（西暦） */
  year: number;
  /** 支払金額（円） */
  payment: number;
  /** 源泉徴収税額（円） */
  withholdingTax: number;
  /** 給与所得控除後の金額（円）。書かれていなければ無い */
  afterDeduction?: number;
  /** 社会保険料等の金額（円）。書かれていなければ無い */
  socialInsurance?: number;
  payer?: string;
}

export interface Withholding extends WithholdingInput {
  id: string;
  createdAt: string;
}

/** 入力の誤り。画面にそのまま出せる文面を持つ。 */
export class PayrollInputError extends Error {}

const MAX_AMOUNT = 1_000_000_000_000;

/**
 * 個人番号（12桁）や法人番号（13桁）のような長い数字の並びを消す。
 * AIには出力しないよう指示しているが、万一まぎれ込んでも保存・表示しないための最後の歯止め。
 */
export function scrubNumbers(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/\d(?:[\s\-‐−ー]?\d){10,}/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function yenAmount(v: unknown, what: string, min = 0): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > MAX_AMOUNT) throw new PayrollInputError(`${what}が正しくありません`);
  return v;
}

/** 書かれていない項目（AIは -1 で返す）は、無いものとして扱う。 */
function optionalYen(v: unknown, what: string): number | undefined {
  if (v === undefined || v === null || v === -1) return undefined;
  return yenAmount(v, what);
}

function validDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function payerOf(v: unknown): { payer?: string } {
  const payer = typeof v === 'string' ? scrubNumbers(v).slice(0, 40) : '';
  return payer ? { payer } : {};
}

/** AIの読み取り結果を候補にそろえる。支給日が無くても捨てない（確認画面で本人が入れる）。 */
export function parsePayslipCandidate(input: Record<string, unknown>): PayslipCandidate {
  const hasDate = validDate(input.payDate);
  const { payDate: _unused, ...rest } = parsePayslipInput({ ...input, payDate: hasDate ? input.payDate : '2000-01-01' });
  return {
    ...rest,
    ...(hasDate ? { payDate: input.payDate as string } : {}),
    ...(validDate(input.issueDate) ? { issueDate: input.issueDate } : {}),
    ...(typeof input.forMonth === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(input.forMonth) ? { forMonth: input.forMonth } : {}),
  };
}

export function parsePayslipInput(input: Record<string, unknown>): PayslipInput {
  if (!validDate(input.payDate)) throw new PayrollInputError('支給日を入力してください');
  const gross = yenAmount(input.gross, '総支給額', 1);
  const net = yenAmount(input.net, '手取り（差引支給額）', 1);
  if (net > gross) throw new PayrollInputError('手取りが総支給額より多くなっています');
  const deductions: Deduction[] = [];
  for (const d of Array.isArray(input.deductions) ? input.deductions.slice(0, 40) : []) {
    const item = (d ?? {}) as Record<string, unknown>;
    const name = typeof item.name === 'string' ? scrubNumbers(item.name).slice(0, 30) : '';
    const amount = yenAmount(item.amount, '控除の金額');
    if (name && amount > 0) deductions.push({ name, amount });
  }
  return { kind: input.kind === 'bonus' ? 'bonus' : 'salary', payDate: input.payDate, gross, net, deductions, ...payerOf(input.payer) };
}

export function parseWithholdingInput(input: Record<string, unknown>): WithholdingInput {
  const year = input.year;
  if (typeof year !== 'number' || !Number.isInteger(year) || year < 1990 || year > 2100) throw new PayrollInputError('何年分かが正しくありません');
  const payment = yenAmount(input.payment, '支払金額', 1);
  const withholdingTax = yenAmount(input.withholdingTax, '源泉徴収税額');
  const afterDeduction = optionalYen(input.afterDeduction, '給与所得控除後の金額');
  const socialInsurance = optionalYen(input.socialInsurance, '社会保険料等の金額');
  return {
    year,
    payment,
    withholdingTax,
    ...(afterDeduction !== undefined ? { afterDeduction } : {}),
    ...(socialInsurance !== undefined ? { socialInsurance } : {}),
    ...payerOf(input.payer),
  };
}

/** 控除の合計。 */
export function deductionTotal(p: Pick<PayslipInput, 'deductions'>): number {
  return p.deductions.reduce((a, d) => a + d.amount, 0);
}

/** 総支給額 − 控除の合計 が手取りと合っているか（合わなければ、読み取りを確かめてもらう）。 */
export function payslipAddsUp(p: PayslipInput): boolean {
  return p.deductions.length > 0 && p.gross - deductionTotal(p) === p.net;
}

const DAYS_BEFORE = 3;
const DAYS_AFTER = 3;

function dayDiff(a: string, b: string): number {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);
}

/**
 * 給与明細を、銀行の明細にある入金（手取りと同じ金額、支給日の前後3日）と突き合わせる。
 * 振替の突き合わせ（linkTransfers）のあとに呼ぶ。
 * 入金が見つからない給与明細は、銀行の明細が無い月と見て、手取りを収入に数える（counted）。
 * あとから同じ入金を含む明細を読み込めば対になり、収入は入金の側だけで数える。
 * ただし、近い日に金額の違う給与の入金があるときは、二重に数えるおそれがあるので数えず、issue を付ける。
 */
export function linkPayslips(payslips: Payslip[], entries: MoneyEntry[]): void {
  for (const e of entries) delete e.payslipId;
  const sorted = [...payslips].sort((a, b) => a.payDate.localeCompare(b.payDate) || a.createdAt.localeCompare(b.createdAt));
  for (const p of sorted) {
    delete p.entryId;
    delete p.issue;
    delete p.counted;
    let best: MoneyEntry | undefined;
    for (const e of entries) {
      // 自分の口座からの振替の入金は、給与ではない
      if (e.type !== 'income' || e.amount !== p.net || e.payslipId || e.transferIn) continue;
      const diff = dayDiff(e.date, p.payDate);
      if (diff < -DAYS_BEFORE || diff > DAYS_AFTER) continue;
      if (!best || Math.abs(diff) < Math.abs(dayDiff(best.date, p.payDate))) best = e;
    }
    if (best) {
      p.entryId = best.id;
      best.payslipId = p.id;
    }
  }
  for (const p of sorted) {
    if (p.entryId) continue;
    const category = p.kind === 'bonus' ? '賞与' : '給与';
    const conflict = entries.some(
      (e) => e.type === 'income' && !e.payslipId && !e.excluded && e.category === category && Math.abs(dayDiff(e.date, p.payDate)) <= DAYS_AFTER,
    );
    if (conflict) p.issue = 'salary-amount-mismatch';
    else p.counted = true;
  }
}
