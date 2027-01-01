import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { deriveOne, isUserCategory, linkTransfers, normalizeName, TRANSFER_CATEGORY, type Account, type Rule, type TransferIssue } from './derive.ts';

import { DEFAULT_SURPLUS_START, currentSurplus, surplusDetail, type Surplus, type SurplusDetail } from './surplus.ts';
import { parsePaydayRule, paydayForWorkMonth, paydayOf, type PaydayRule } from './payday.ts';
import { spendingPlan, type SpendingPlan } from './plan.ts';
import { linkPayslips, parsePayslipInput, parseWithholdingInput, PayrollInputError, type Payslip, type PayslipIssue, type Withholding } from './payroll.ts';

export { isUserCategory, normalizeName };
export type { Payslip, Withholding };
export type { Account, Rule, TransferIssue };

export type EntryType = 'income' | 'expense';

/** 収入または支出の1件。金額は円（整数）で持つ。 */
export interface MoneyEntry {
  id: string;
  type: EntryType;
  /** 円。1以上の整数 */
  amount: number;
  category: string;
  /** その収入・支出があった日（YYYY-MM-DD）。時刻は持たないので、時差で日付がずれない */
  date: string;
  memo?: string;
  /** 明細ファイルから取り込んだものには 'import' が入る（手入力には無い） */
  source?: 'import';
  /** どの口座の明細から取り込んだか（自分の口座の id）。手入力や、口座を選ばずに取り込んだものには無い */
  accountId?: string;
  /** true なら、月の収入・支出の合計に数えない（仕送り、自分の口座あての振替など）。設定から決まり、手では付けない */
  excluded?: true;
  /** どのルールでカテゴリと数え方が決まったか */
  ruleId?: string;
  /** 自分の口座との振替のとき、相手の口座 */
  transferAccountId?: string;
  /** 振替の入金側（収入に数えない）の印 */
  transferIn?: true;
  /** 振替の相手の記録（出金と入金の対） */
  pairId?: string;
  /** 振替の突き合わせで見つかった問題 */
  issue?: TransferIssue;
  /** 突き合わせで対になった給与明細 */
  payslipId?: string;
  /** カテゴリを決めたのが本人（user）かAI（ai）かルール（rule）か。本人が決めたものは、更新で上書きしない */
  categoryBy?: 'user' | 'ai' | 'rule';
  /** ルールがカテゴリを付ける前のカテゴリ。ルールが外れたら、ここへ戻す */
  baseCategory?: string;
  createdAt: string;
  updatedAt?: string;
}

export interface MonthSummary {
  income: number;
  expense: number;
  /** 収入に数えない入金（仕送りなど）の合計。income には含めていない */
  excludedIncome: number;
  /** 支出に数えない出金（ルールで別枠にしたもの。投資など）の合計。expense には含めていない */
  excludedExpense: number;
  /** income のうち、給与明細から数えた分（銀行の明細に入金が無い月の手取り） */
  payslipIncome: number;
  /** 自分の口座あての振替の合計。expense には含めていない */
  transferOut: number;
  /** 収入 − 支出 */
  balance: number;
  /** 支出のカテゴリ別合計（多い順） */
  expenseByCategory: { category: string; amount: number }[];
  /** 収入のカテゴリ別合計（多い順） */
  incomeByCategory: { category: string; amount: number }[];
}

interface MoneyData {
  version: 1;
  entries: Record<string, MoneyEntry>;
  /** 本人が手で決めた、1期間（給料日から次の給料日まで。給料日が未設定なら1か月）に使う予算（円）。null なら収入から自動で出す */
  monthlyBudget: number | null;
  /** 「開発部に回せるお金」で、生活費の1日平均を出すのに使う記録の起点の月（YYYY-MM）。これより前の支出は参考にしない */
  surplusStart?: string;
  /** 本人が決めた、1期間の生活費の予想（円）。無ければ平均から自動で出す */
  livingEstimate?: number;
  /** 名前で決めるルール */
  rules: Rule[];
  /** 自分の口座 */
  accounts: Account[];
  /** 給与明細（収入には数えず、銀行の入金と突き合わせる） */
  payslips: Payslip[];
  /** 源泉徴収票（年ごとの記録） */
  withholdings: Withholding[];
  /** 給料日の決まり。決めていなければ null */
  payday: PaydayRule | null;
}

/** 確認が必要な取引（振替の行き先が分からない、振り込み先の明細が無い、など）。 */
export interface MoneyIssue {
  id: string;
  date: string;
  type: EntryType;
  amount: number;
  memo?: string;
  issue: TransferIssue | PayslipIssue;
  /** 給与明細についての確認なら true（id は給与明細の id） */
  payslip?: true;
  /** 振り込み先（または出どころ）の口座の名前。分からなければ無い */
  accountName?: string;
}

const MAX_RULES = 50;

const MAX_ACCOUNTS = 30;
const MAX_PAYSLIPS = 600;
const MAX_WITHHOLDINGS = 100;

function parseKeywords(raw: unknown, what: string): string[] {
  const list = Array.isArray(raw) ? raw : [];
  const keywords = [...new Set(list.filter((k): k is string => typeof k === 'string').map((k) => k.trim()).filter(Boolean))];
  if (keywords.length > 10) throw new MoneyInputError('名前は1つにつき10個までです');
  for (const k of keywords) {
    if (k.length > 40) throw new MoneyInputError('名前は40文字までです');
    // 短すぎる言葉は、関係のない記録まで巻き込むので受け付けない
    if (normalizeName(k).length < 2) throw new MoneyInputError(`「${k}」は短すぎます。${what}は2文字以上にしてください`);
  }
  return keywords;
}

function parseRuleInput(input: Record<string, unknown>): Omit<Rule, 'id'> {
  const keywords = parseKeywords(input.keywords, '名前');
  if (keywords.length === 0) throw new MoneyInputError('名前を入力してください');
  const applies = input.applies === 'expense' ? 'expense' : 'income';
  // 何も指定が無ければ、これまでどおり「入金を仕送りとして収入に数えない」ルールになる
  const category = typeof input.category === 'string' && input.category.trim() ? input.category.trim() : applies === 'income' ? '仕送り' : '';
  if (!category) throw new MoneyInputError('付けるカテゴリを入力してください');
  if (category.length > MAX_CATEGORY) throw new MoneyInputError(`カテゴリは${MAX_CATEGORY}文字までです`);
  if (category === TRANSFER_CATEGORY) throw new MoneyInputError('「振替」は自分の口座あての移動に使います。自分の口座として登録してください');
  const exclude = typeof input.exclude === 'boolean' ? input.exclude : applies === 'income';
  return { keywords, category, applies, exclude };
}

function parseAccountInput(input: Record<string, unknown>): Omit<Account, 'id'> {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new MoneyInputError('口座の名前を入力してください');
  if (name.length > 30) throw new MoneyInputError('口座の名前は30文字までです');
  // 照合に使う言葉が無ければ、口座の名前そのものを使う
  const given = parseKeywords(input.keywords, '照合に使う名前');
  const keywords = given.length > 0 ? given : parseKeywords([name], '口座の名前');
  return { name, keywords };
}

/** ルールを今の記録に反映したときの結果。 */
export interface ReapplyResult {
  /** カテゴリや数え方（合計に数えない・振替・確認が必要、など）が変わった件数 */
  changed: number;
  /** 本人が決めたカテゴリだったため、カテゴリはそのままにした件数 */
  keptManual: number;
}

/** 最初から用意してあるカテゴリ。画面の選択肢と、明細の解析でAIに選ばせる候補に使う。 */
export const DEFAULT_CATEGORIES: Record<EntryType, string[]> = {
  expense: ['食費', '日用品', '交通', '住まい', '水道・光熱', '通信', '医療', '交際', '趣味・娯楽', '衣服', '教育', 'サブスク', '仮想通貨投資', 'カード引き落とし', '振替', 'その他'],
  income: ['給与', '賞与', '副収入', '返金', '振替', 'その他'],
};

/** 入力の誤り。画面にそのまま出せる文面を持つ。 */
export class MoneyInputError extends Error {}

const MAX_AMOUNT = 1_000_000_000_000;
const MAX_CATEGORY = 30;
const MAX_MEMO = 200;

function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  // 2月30日のような存在しない日は、作り直すと別の日になるので弾ける
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function isValidMonth(s: string): boolean {
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(s);
}

function parseAmount(v: unknown, what: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > MAX_AMOUNT) {
    throw new MoneyInputError(`${what}は1円以上の整数で入力してください`);
  }
  return v;
}

/** 画面から届いた内容を確かめ、保存できる形にそろえる。 */
export function parseEntryInput(input: Record<string, unknown>): Omit<MoneyEntry, 'id' | 'createdAt' | 'updatedAt' | 'source'> {
  if (input.type !== 'income' && input.type !== 'expense') throw new MoneyInputError('収入か支出かを選んでください');
  const amount = parseAmount(input.amount, '金額');
  const category = typeof input.category === 'string' ? input.category.trim() : '';
  if (!category) throw new MoneyInputError('カテゴリを選んでください');
  if (category.length > MAX_CATEGORY) throw new MoneyInputError(`カテゴリは${MAX_CATEGORY}文字までです`);
  if (typeof input.date !== 'string' || !isValidDate(input.date)) throw new MoneyInputError('日付が正しくありません');
  const memo = typeof input.memo === 'string' ? input.memo.trim() : '';
  if (memo.length > MAX_MEMO) throw new MoneyInputError(`メモは${MAX_MEMO}文字までです`);
  return { type: input.type, amount, category, date: input.date, ...(memo ? { memo } : {}) };
}

/**
 * 収入・支出の記録をJSONファイルに保存する小さなストア。
 * 受信箱とは別のファイルにして、受信箱側の整理（古いものの削除）の影響を受けないようにする。
 */
export class MoneyStore {
  private data: MoneyData = { version: 1, entries: {}, monthlyBudget: null, rules: [], accounts: [], payslips: [], withholdings: [], payday: null };
  private readonly path: string;
  private saving: Promise<void> = Promise.resolve();
  /** 直前の addMany で、新しく記録せず口座だけを付けた件数 */
  lastAdopted = 0;

  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<MoneyData>;
      this.data = {
        version: 1,
        entries: raw.entries ?? {},
        monthlyBudget: raw.monthlyBudget ?? null,
        ...(raw.surplusStart && isValidMonth(raw.surplusStart) ? { surplusStart: raw.surplusStart } : {}),
        ...(typeof raw.livingEstimate === 'number' ? { livingEstimate: raw.livingEstimate } : {}),
        // 以前のルールは「入金を収入に数えない」だけだったので、その意味で読み込む
        rules: (raw.rules ?? []).map((r) => ({ ...r, applies: r.applies ?? 'income', exclude: r.exclude ?? true })),
        accounts: raw.accounts ?? [],
        payslips: raw.payslips ?? [],
        withholdings: raw.withholdings ?? [],
        payday: raw.payday ? { ...raw.payday, month: raw.payday.month ?? 'same' } : null,
      };
      // 突き合わせの決まりが変わっても、読み込んだ時点で今の決まりにそろえる
      this.relink();
    } catch (err) {
      // ファイルが壊れているときは、空で上書きしてしまわないよう起動を止める
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  /** 保存する。続けて呼ばれても順番に書き、書きかけのファイルが混ざらないようにする。 */
  save(): Promise<void> {
    const run = async () => {
      await mkdir(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.tmp`;
      await writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8');
      await rename(tmp, this.path);
    };
    this.saving = this.saving.then(run, run);
    return this.saving;
  }

  /** 新しい記録に設定を当てはめ、振替の突き合わせを全体でやり直す。 */
  private settle(entries: MoneyEntry[]): void {
    for (const e of entries) deriveOne(e, this.data.rules, this.data.accounts);
    this.relink();
  }

  /** 振替の突き合わせを全体でやり直す（記録が増えた・減った・変わったあとに呼ぶ）。 */
  relink(): void {
    const entries = Object.values(this.data.entries);
    linkTransfers(entries, this.data.accounts);
    linkPayslips(this.data.payslips, entries);
  }

  /**
   * 給与明細と源泉徴収票を記録する。1件でもおかしければ、何も記録しない。
   * すでに同じもの（給与明細: 支給日・総支給額・手取り、源泉徴収票: 年・支払金額・支払者）があれば、二重にせず飛ばす。
   */
  addDocuments(input: { payslips?: unknown; withholdings?: unknown }, now = new Date()): { payslips: number; withholdings: number; skipped: number } {
    const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);
    let slips, holds;
    try {
      slips = list(input.payslips).map((p) => parsePayslipInput(p ?? {}));
      holds = list(input.withholdings).map((w) => parseWithholdingInput(w ?? {}));
    } catch (err) {
      if (err instanceof PayrollInputError) throw new MoneyInputError(err.message);
      throw err;
    }
    if (slips.length + holds.length === 0) throw new MoneyInputError('記録するものが選ばれていません');
    if (this.data.payslips.length + slips.length > MAX_PAYSLIPS || this.data.withholdings.length + holds.length > MAX_WITHHOLDINGS) throw new MoneyInputError('給与明細・源泉徴収票の件数が多すぎます');
    const result = { payslips: 0, withholdings: 0, skipped: 0 };
    for (const p of slips) {
      if (this.data.payslips.some((o) => o.payDate === p.payDate && o.gross === p.gross && o.net === p.net)) result.skipped++;
      else {
        this.data.payslips.push({ id: randomUUID(), ...p, createdAt: now.toISOString() });
        result.payslips++;
      }
    }
    for (const w of holds) {
      if (this.data.withholdings.some((o) => o.year === w.year && o.payment === w.payment && (o.payer ?? '') === (w.payer ?? ''))) result.skipped++;
      else {
        this.data.withholdings.push({ id: randomUUID(), ...w, createdAt: now.toISOString() });
        result.withholdings++;
      }
    }
    this.relink();
    return result;
  }

  /** 手取りと同じ金額で、まだどの給与明細とも対になっていない入金の日付（支給日を入れるときの参考。最大5つ、新しい順）。 */
  depositDatesFor(net: number): string[] {
    return [...new Set(Object.values(this.data.entries).filter((e) => e.type === 'income' && e.amount === net && !e.payslipId && !e.transferIn).map((e) => e.date))]
      .sort((a, b) => b.localeCompare(a))
      .slice(0, 5);
  }

  /** 今日あといくら使えるか（today は端末の日付 YYYY-MM-DD）。 */
  plan(today: string): SpendingPlan {
    return spendingPlan({ entries: Object.values(this.data.entries), payslips: this.data.payslips, payday: this.data.payday, manualBudget: this.data.monthlyBudget, today });
  }

  private surplusInput(today: string) {
    return { entries: Object.values(this.data.entries), payslips: this.data.payslips, payday: this.data.payday, manualBudget: this.data.monthlyBudget, today, startMonth: this.surplusStart, manualLiving: this.livingEstimate };
  }

  /** 開発部に回せるお金（期間の終わりまでに使える残り − これからの生活費の予想）。外に渡すのはこの数字と期間だけ。 */
  surplus(today: string): Surplus {
    return currentSurplus(this.surplusInput(today));
  }

  /** その内訳。本人がアプリの画面で確かめるためのもので、外には渡さない。 */
  surplusDetail(today: string): SurplusDetail {
    return surplusDetail(this.surplusInput(today));
  }

  /** 生活費の1日平均を出すのに使う記録の、起点の月（YYYY-MM） */
  get surplusStart(): string {
    return this.data.surplusStart ?? DEFAULT_SURPLUS_START;
  }

  setSurplusStart(month: unknown): void {
    if (typeof month !== 'string' || !isValidMonth(month)) throw new MoneyInputError('平均を出し始める月を選んでください');
    this.data.surplusStart = month;
  }

  /** 本人が決めた、1期間の生活費の予想（円）。決めていなければ null */
  get livingEstimate(): number | null {
    return this.data.livingEstimate ?? null;
  }

  /** null で、平均からの自動の予想に戻す。 */
  setLivingEstimate(v: unknown): void {
    if (v === null) delete this.data.livingEstimate;
    else this.data.livingEstimate = parseAmount(v, '生活費の予想');
  }

  get payday(): PaydayRule | null {
    return this.data.payday;
  }

  /** 給料日の決まりを決める。null で「決めない」に戻す。 */
  setPayday(input: unknown): void {
    try {
      this.data.payday = parsePaydayRule(input);
    } catch (err) {
      throw new MoneyInputError((err as Error).message);
    }
  }

  /**
   * 支給日が書かれていない給与明細の支給日を、給料日の決まりから求める（決まりが無い・手がかりが無いときは undefined）。
   * 「○月分」が分かれば、設定（当月払いか翌月払いか）に従う。分からなければ、発行日の月の給料日にする。
   */
  guessPayDate(c: { issueDate?: string; forMonth?: string }): string | undefined {
    const rule = this.data.payday;
    if (!rule) return undefined;
    if (c.forMonth) return paydayForWorkMonth(c.forMonth, rule);
    return c.issueDate ? paydayOf(c.issueDate.slice(0, 7), rule) : undefined;
  }

  /** 指定した月（支給日の月）の給与明細。 */
  payslips(month: string): Payslip[] {
    return this.data.payslips.filter((p) => p.payDate.startsWith(`${month}-`)).sort((a, b) => a.payDate.localeCompare(b.payDate));
  }

  /** 源泉徴収票（新しい年が先）。 */
  get withholdings(): Withholding[] {
    return [...this.data.withholdings].sort((a, b) => b.year - a.year || a.createdAt.localeCompare(b.createdAt));
  }

  removePayslip(id: string): boolean {
    const before = this.data.payslips.length;
    this.data.payslips = this.data.payslips.filter((p) => p.id !== id);
    this.relink();
    return this.data.payslips.length < before;
  }

  removeWithholding(id: string): boolean {
    const before = this.data.withholdings.length;
    this.data.withholdings = this.data.withholdings.filter((w) => w.id !== id);
    return this.data.withholdings.length < before;
  }

  add(input: Record<string, unknown>, now = new Date()): MoneyEntry {
    const entry: MoneyEntry = { id: randomUUID(), ...parseEntryInput(input), categoryBy: 'user', createdAt: now.toISOString() };
    this.data.entries[entry.id] = entry;
    this.settle([entry]);
    return entry;
  }

  /**
   * 明細から取り込んだ候補をまとめて記録する。1件でもおかしければ、何も記録しない。
   * accountId は、その明細がどの口座のものか（自分の口座の id）。
   */
  addMany(inputs: Record<string, unknown>[], accountId?: string, now = new Date()): MoneyEntry[] {
    if (accountId !== undefined && !this.data.accounts.some((a) => a.id === accountId)) throw new MoneyInputError('選んだ口座が見つかりません');
    const parsed = inputs.map((input, i) => {
      try {
        // 候補の画面で本人がカテゴリを選び直したものは、本人が決めたカテゴリとして覚えておく
        return { ...parseEntryInput(input), categoryBy: input.categoryEdited === true ? ('user' as const) : ('ai' as const) };
      } catch (err) {
        throw new MoneyInputError(`${i + 1}件目: ${(err as Error).message}`);
      }
    });
    // 口座を選ばずに取り込み済みの同じ行（日付・金額・向き・メモが同じ）は、二重に記録せず、口座だけを付ける
    const adopted = new Set<string>();
    const fresh = parsed.filter((p) => {
      if (!accountId) return true;
      const same = Object.values(this.data.entries).find(
        (e) => !e.accountId && !adopted.has(e.id) && e.source === 'import' && e.date === p.date && e.amount === p.amount && e.type === p.type && (e.memo ?? '') === (p.memo ?? ''),
      );
      if (!same) return true;
      same.accountId = accountId;
      adopted.add(same.id);
      return false;
    });
    this.lastAdopted = adopted.size;
    const entries = fresh.map((p): MoneyEntry => ({ id: randomUUID(), ...p, source: 'import', ...(accountId ? { accountId } : {}), createdAt: now.toISOString() }));
    for (const e of entries) this.data.entries[e.id] = e;
    this.settle([...entries, ...[...adopted].map((id) => this.data.entries[id])]);
    return entries;
  }

  /** 明細の候補に、いまの設定を当てはめるとどうなるか（画面の下見用。記録はしない）。 */
  preview(c: { type: EntryType; amount: number; category: string; date: string; memo?: string }): { category: string; excluded: boolean; transfer: boolean } {
    const e: MoneyEntry = { id: '', ...c, source: 'import', categoryBy: 'ai', createdAt: '' };
    deriveOne(e, this.data.rules, this.data.accounts);
    return { category: e.category, excluded: e.excluded === true, transfer: e.transferAccountId !== undefined };
  }

  /**
   * 同じ金額・同じ向き（収入/支出）の記録が、同じ日にすでにあるか。明細を二重に取り込むのを防ぐ目安。
   * その場で手入力した記録は、明細の日付と1日ずれることがあるので、前後1日まで同じものの候補と見なす（メモは比べない）。
   */
  hasSimilar(c: { type: EntryType; amount: number; date: string }): boolean {
    const near = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) <= 86_400_000;
    return Object.values(this.data.entries).some((e) => e.amount === c.amount && e.type === c.type && (e.date === c.date || (e.source !== 'import' && near(e.date, c.date))));
  }

  update(id: string, input: Record<string, unknown>, now = new Date()): MoneyEntry | undefined {
    const old = this.data.entries[id];
    if (!old) return undefined;
    const entry: MoneyEntry = {
      id,
      ...parseEntryInput(input),
      ...(old.source ? { source: old.source } : {}),
      ...(old.accountId ? { accountId: old.accountId } : {}),
      categoryBy: 'user',
      createdAt: old.createdAt,
      updatedAt: now.toISOString(),
    };
    // 数え方は、直したあとの内容で設定から決め直す。カテゴリは手で決めたものを優先する
    this.data.entries[id] = entry;
    this.settle([entry]);
    return entry;
  }

  remove(id: string): boolean {
    if (!this.data.entries[id]) return false;
    delete this.data.entries[id];
    this.relink();
    return true;
  }

  get(id: string): MoneyEntry | undefined {
    return this.data.entries[id];
  }

  /** 指定した月（YYYY-MM）の記録。新しい日付が先。 */
  list(month: string): MoneyEntry[] {
    return Object.values(this.data.entries)
      .filter((e) => e.date.startsWith(`${month}-`))
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt));
  }

  summary(month: string): MonthSummary {
    const totals = { income: new Map<string, number>(), expense: new Map<string, number>() };
    let excludedIncome = 0;
    let excludedExpense = 0;
    let transferOut = 0;
    // 銀行の明細に入金が無い月は、給与明細の手取りを収入に数える
    let payslipIncome = 0;
    for (const p of this.payslips(month)) {
      if (!p.counted) continue;
      const category = p.kind === 'bonus' ? '賞与' : '給与';
      totals.income.set(category, (totals.income.get(category) ?? 0) + p.net);
      payslipIncome += p.net;
    }
    for (const e of this.list(month)) {
      if (!e.excluded) totals[e.type].set(e.category, (totals[e.type].get(e.category) ?? 0) + e.amount);
      else if (e.type === 'expense' && e.transferAccountId) transferOut += e.amount;
      else if (e.type === 'expense') excludedExpense += e.amount;
      // 振替の入金（transferIn）は、ただの移動なので別枠にも出さない
      else if (!e.transferIn) excludedIncome += e.amount;
    }
    const sorted = (m: Map<string, number>) =>
      [...m].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category, 'ja'));
    const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
    const income = sum(totals.income);
    const expense = sum(totals.expense);
    return { income, expense, excludedIncome, excludedExpense, payslipIncome, transferOut, balance: income - expense, expenseByCategory: sorted(totals.expense), incomeByCategory: sorted(totals.income) };
  }

  get rules(): Rule[] {
    return this.data.rules;
  }

  addRule(input: Record<string, unknown>): Rule {
    if (this.data.rules.length >= MAX_RULES) throw new MoneyInputError(`ルールは${MAX_RULES}個までです`);
    const rule: Rule = { id: randomUUID(), ...parseRuleInput(input) };
    this.data.rules.push(rule);
    return rule;
  }

  removeRule(id: string): boolean {
    const before = this.data.rules.length;
    this.data.rules = this.data.rules.filter((r) => r.id !== id);
    return this.data.rules.length < before;
  }

  get accounts(): Account[] {
    return this.data.accounts;
  }

  addAccount(input: Record<string, unknown>): Account {
    if (this.data.accounts.length >= MAX_ACCOUNTS) throw new MoneyInputError(`口座は${MAX_ACCOUNTS}個までです`);
    const parsed = parseAccountInput(input);
    if (this.data.accounts.some((a) => a.name === parsed.name)) throw new MoneyInputError('同じ名前の口座がすでにあります');
    const account: Account = { id: randomUUID(), ...parsed };
    this.data.accounts.push(account);
    return account;
  }

  removeAccount(id: string): boolean {
    const before = this.data.accounts.length;
    this.data.accounts = this.data.accounts.filter((a) => a.id !== id);
    return this.data.accounts.length < before;
  }

  /** 確認が必要な取引（全期間。新しい日付が先）。 */
  issues(): MoneyIssue[] {
    const name = (id?: string) => this.data.accounts.find((a) => a.id === id)?.name;
    const fromEntries = Object.values(this.data.entries)
      .filter((e) => e.issue !== undefined)
      .sort((a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt))
      .map((e): MoneyIssue => ({ id: e.id, date: e.date, type: e.type, amount: e.amount, ...(e.memo ? { memo: e.memo } : {}), issue: e.issue!, ...(name(e.transferAccountId) ? { accountName: name(e.transferAccountId) } : {}) }));
    const fromPayslips = this.data.payslips
      .filter((p) => p.issue !== undefined)
      .map((p): MoneyIssue => ({ id: p.id, date: p.payDate, type: 'income', amount: p.net, memo: p.kind === 'bonus' ? '賞与明細の手取り' : '給与明細の手取り', issue: p.issue!, payslip: true }));
    // 入金が見つからないだけの給与明細（銀行の明細が無い月）は、確認が必要には出さない
    return [...fromEntries, ...fromPayslips].sort((a, b) => b.date.localeCompare(a.date));
  }

  /**
   * いまの設定（名前で決めるルール・自分の口座）を、すでにある記録すべてに当てはめ直し、振替の突き合わせもやり直す。
   * カテゴリは、本人が決めた記録では変えない。
   * dryRun なら、何件変わるかを数えるだけで書き換えない。
   */
  reapplyRules(dryRun = false): ReapplyResult {
    const next = structuredClone(Object.values(this.data.entries));
    let keptManual = 0;
    for (const e of next) if (deriveOne(e, this.data.rules, this.data.accounts)) keptManual++;
    linkTransfers(next, this.data.accounts);
    const slips = structuredClone(this.data.payslips);
    linkPayslips(slips, next);
    const watched = ['category', 'excluded', 'ruleId', 'transferAccountId', 'transferIn', 'pairId', 'issue', 'payslipId'] as const;
    // 突き合わせられなくなった・られるようになった給与明細も、変わった件数に数える（対になった入金の側は下で数える）
    let changed = slips.filter((p, i) => {
      const old = this.data.payslips[i];
      return !p.entryId && !old.entryId && (p.issue !== old.issue || p.counted !== old.counted);
    }).length;
    if (!dryRun) this.data.payslips = slips;
    for (const e of next) {
      const old = this.data.entries[e.id];
      if (watched.some((k) => old[k] !== e[k])) changed++;
      if (!dryRun) this.data.entries[e.id] = e;
    }
    return { changed, keptManual };
  }

  /** AIでカテゴリを付け直してよい記録（本人が決めたもの・ルールで決まったもの・メモが無いものは除く）。 */
  recategorizeTargets(): MoneyEntry[] {
    return Object.values(this.data.entries)
      .filter((e) => !isUserCategory(e) && e.categoryBy !== 'rule' && !e.ruleId && !e.transferAccountId && Boolean(e.memo))
      .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));
  }

  /** AIが付け直したカテゴリを記録に入れる。選べるカテゴリ以外や、対象外の記録は無視する。変わった件数を返す。 */
  applyCategories(categories: Map<string, string>): number {
    const allowed = new Set(this.recategorizeTargets().map((e) => e.id));
    let changed = 0;
    for (const [id, category] of categories) {
      const e = this.data.entries[id];
      if (!e || !allowed.has(id) || !this.categoryChoices(e.type).includes(category)) continue;
      e.categoryBy = 'ai';
      if (e.category === category) continue;
      e.category = category;
      changed++;
    }
    return changed;
  }

  /** これまでに使ったカテゴリ（よく使う順）。入力の候補に出す。 */
  categories(type: EntryType): string[] {
    const count = new Map<string, number>();
    for (const e of Object.values(this.data.entries)) if (e.type === type) count.set(e.category, (count.get(e.category) ?? 0) + 1);
    return [...count].sort((a, b) => b[1] - a[1]).map(([c]) => c);
  }

  /** 入力や明細の解析で選べるカテゴリ（最初から用意してあるもの＋これまでに使ったもの）。 */
  categoryChoices(type: EntryType): string[] {
    return [...new Set([...DEFAULT_CATEGORIES[type], ...this.categories(type)])];
  }

  get monthlyBudget(): number | null {
    return this.data.monthlyBudget;
  }

  /** 1か月の支出の予算を決める。null で「決めない」に戻す。 */
  setMonthlyBudget(v: unknown): void {
    this.data.monthlyBudget = v === null ? null : parseAmount(v, '予算');
  }
}
