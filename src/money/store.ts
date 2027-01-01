import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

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
  /** true なら、月の収入の合計に数えない（仕送りなど）。ルールから決まり、手では付けない */
  excluded?: true;
  /** どのルールでカテゴリと excluded が決まったか */
  ruleId?: string;
  /** カテゴリを決めたのが本人（user）かAI（ai）か。本人が決めたものは、更新で上書きしない */
  categoryBy?: 'user' | 'ai';
  createdAt: string;
  updatedAt?: string;
}

export interface MonthSummary {
  income: number;
  expense: number;
  /** 収入に数えない入金（仕送りなど）の合計。income には含めていない */
  excludedIncome: number;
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
  /** 1か月の支出の予算（円）。決めていなければ null */
  monthlyBudget: number | null;
  /** 「この振込元からの入金は収入に数えない」というルール */
  rules: IncomeRule[];
}

/** 収入に数えない振込元のルール。名前は表記がゆれるので、言葉を複数持てる（漢字とカナなど）。 */
export interface IncomeRule {
  id: string;
  /** メモ（摘要）にこのどれかが含まれていたら当てはまる */
  keywords: string[];
  /** 当てはまった記録に付けるカテゴリ（例: 仕送り） */
  category: string;
}

/**
 * 名前の照合用に表記をそろえる。明細では半角カナ・全角英数・空白の有無・小さい「ョ」の大小などがゆれるため、
 * 半角→全角カナ、ひらがな→カタカナ、小さいカナ→大きいカナにし、空白と区切りの記号を取り除く。
 */
export function normalizeName(text: string): string {
  const small = 'ァィゥェォッャュョヮヵヶ';
  const large = 'アイウエオツヤユヨワカケ';
  return text
    .normalize('NFKC')
    .replace(/[\u3041-\u3096]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0x60))
    .replace(/[ァィゥェォッャュョヮヵヶ]/g, (c) => large[small.indexOf(c)])
    .replace(/[\s・.,，、。()（）\-‐−ー_/]/g, '')
    .toUpperCase();
}

const MAX_RULES = 50;

function parseRuleInput(input: Record<string, unknown>): Omit<IncomeRule, 'id'> {
  const list = Array.isArray(input.keywords) ? input.keywords : [];
  const keywords = [...new Set(list.filter((k): k is string => typeof k === 'string').map((k) => k.trim()).filter(Boolean))];
  if (keywords.length === 0) throw new MoneyInputError('振込元の名前を入力してください');
  if (keywords.length > 10) throw new MoneyInputError('名前は1つのルールにつき10個までです');
  for (const k of keywords) {
    if (k.length > 40) throw new MoneyInputError('名前は40文字までです');
    // 短すぎる言葉は、関係のない入金まで巻き込むので受け付けない
    if (normalizeName(k).length < 2) throw new MoneyInputError(`「${k}」は短すぎます。2文字以上の名前にしてください`);
  }
  const category = typeof input.category === 'string' && input.category.trim() ? input.category.trim() : '仕送り';
  if (category.length > MAX_CATEGORY) throw new MoneyInputError(`カテゴリは${MAX_CATEGORY}文字までです`);
  return { keywords, category };
}

/**
 * カテゴリを本人が決めた記録か。更新（ルールやAIでの付け直し）で上書きしてはいけないものの目印。
 * categoryBy が無い古い記録は、手入力か、あとから直したものを本人が決めたとみなす。
 */
export function isUserCategory(e: MoneyEntry): boolean {
  if (e.categoryBy) return e.categoryBy === 'user';
  return e.updatedAt !== undefined || e.source !== 'import';
}

/** ルールを今の記録に反映したときの結果。 */
export interface ReapplyResult {
  /** 「収入に数えない」の印やカテゴリが変わった件数 */
  changed: number;
  /** 本人が決めたカテゴリだったため、カテゴリはそのままにした件数 */
  keptManual: number;
}

/** 最初から用意してあるカテゴリ。画面の選択肢と、明細の解析でAIに選ばせる候補に使う。 */
export const DEFAULT_CATEGORIES: Record<EntryType, string[]> = {
  expense: ['食費', '日用品', '交通', '住まい', '水道・光熱', '通信', '医療', '交際', '趣味・娯楽', '衣服', '教育', 'サブスク', 'カード引き落とし', '振替', 'その他'],
  income: ['給与', '賞与', '副収入', '返金', 'その他'],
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
  private data: MoneyData = { version: 1, entries: {}, monthlyBudget: null, rules: [] };
  private readonly path: string;
  private saving: Promise<void> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  async load(): Promise<void> {
    try {
      const raw = JSON.parse(await readFile(this.path, 'utf8')) as Partial<MoneyData>;
      this.data = { version: 1, entries: raw.entries ?? {}, monthlyBudget: raw.monthlyBudget ?? null, rules: raw.rules ?? [] };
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

  add(input: Record<string, unknown>, now = new Date()): MoneyEntry {
    const entry: MoneyEntry = this.withRule({ id: randomUUID(), ...parseEntryInput(input), categoryBy: 'user', createdAt: now.toISOString() });
    this.data.entries[entry.id] = entry;
    return entry;
  }

  /** 明細から取り込んだ候補をまとめて記録する。1件でもおかしければ、何も記録しない。 */
  addMany(inputs: Record<string, unknown>[], now = new Date()): MoneyEntry[] {
    const parsed = inputs.map((input, i) => {
      try {
        // 候補の画面で本人がカテゴリを選び直したものは、本人が決めたカテゴリとして覚えておく
        return { ...parseEntryInput(input), categoryBy: input.categoryEdited === true ? ('user' as const) : ('ai' as const) };
      } catch (err) {
        throw new MoneyInputError(`${i + 1}件目: ${(err as Error).message}`);
      }
    });
    const entries = parsed.map((p): MoneyEntry => this.withRule({ id: randomUUID(), ...p, source: 'import', createdAt: now.toISOString() }));
    for (const e of entries) this.data.entries[e.id] = e;
    return entries;
  }

  /** 同じ日・同じ金額・同じ向き（収入/支出）の記録がすでにあるか。明細を二重に取り込むのを防ぐ目安。 */
  hasSimilar(c: { type: EntryType; amount: number; date: string }): boolean {
    return Object.values(this.data.entries).some((e) => e.date === c.date && e.amount === c.amount && e.type === c.type);
  }

  update(id: string, input: Record<string, unknown>, now = new Date()): MoneyEntry | undefined {
    const old = this.data.entries[id];
    if (!old) return undefined;
    const entry: MoneyEntry = { id, ...parseEntryInput(input), ...(old.source ? { source: old.source } : {}), categoryBy: 'user', createdAt: old.createdAt, updatedAt: now.toISOString() };
    // 「収入に数えない」かどうかは、直したあとの内容でルールから決め直す。カテゴリは手で決めたものを優先する
    const rule = this.matchRule(entry);
    if (rule) Object.assign(entry, { excluded: true, ruleId: rule.id });
    this.data.entries[id] = entry;
    return entry;
  }

  remove(id: string): boolean {
    if (!this.data.entries[id]) return false;
    delete this.data.entries[id];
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
    for (const e of this.list(month)) {
      if (e.type === 'income' && e.excluded) excludedIncome += e.amount;
      else totals[e.type].set(e.category, (totals[e.type].get(e.category) ?? 0) + e.amount);
    }
    const sorted = (m: Map<string, number>) =>
      [...m].map(([category, amount]) => ({ category, amount })).sort((a, b) => b.amount - a.amount || a.category.localeCompare(b.category, 'ja'));
    const sum = (m: Map<string, number>) => [...m.values()].reduce((a, b) => a + b, 0);
    const income = sum(totals.income);
    const expense = sum(totals.expense);
    return { income, expense, excludedIncome, balance: income - expense, expenseByCategory: sorted(totals.expense), incomeByCategory: sorted(totals.income) };
  }

  /** 当てはまるルールを探す。対象は入金だけ。 */
  matchRule(e: { type: EntryType; memo?: string }): IncomeRule | undefined {
    if (e.type !== 'income' || !e.memo) return undefined;
    const memo = normalizeName(e.memo);
    return this.data.rules.find((r) => r.keywords.some((k) => memo.includes(normalizeName(k))));
  }

  /** 新しく記録するものにルールを当てはめる。 */
  private withRule(entry: MoneyEntry): MoneyEntry {
    const rule = this.matchRule(entry);
    if (!rule) return entry;
    // 本人が選んだカテゴリはそのままにし、「収入に数えない」の印だけ付ける
    return { ...entry, ...(isUserCategory(entry) ? {} : { category: rule.category }), excluded: true, ruleId: rule.id };
  }

  get rules(): IncomeRule[] {
    return this.data.rules;
  }

  addRule(input: Record<string, unknown>): IncomeRule {
    if (this.data.rules.length >= MAX_RULES) throw new MoneyInputError(`ルールは${MAX_RULES}個までです`);
    const rule: IncomeRule = { id: randomUUID(), ...parseRuleInput(input) };
    this.data.rules.push(rule);
    return rule;
  }

  removeRule(id: string): boolean {
    const before = this.data.rules.length;
    this.data.rules = this.data.rules.filter((r) => r.id !== id);
    return this.data.rules.length < before;
  }

  /**
   * いまのルールを、すでにある記録すべてに当てはめ直す。
   * 「収入に数えない」の印はルールだけで決まるので、全件で付け直す。
   * カテゴリは、本人が決めた記録では変えない。
   * dryRun なら、何件変わるかを数えるだけで書き換えない。
   */
  reapplyRules(dryRun = false): ReapplyResult {
    const result: ReapplyResult = { changed: 0, keptManual: 0 };
    for (const e of Object.values(this.data.entries)) {
      const rule = this.matchRule(e);
      const manual = isUserCategory(e);
      const next: { excluded?: true; ruleId?: string; category: string } = { category: e.category };
      if (rule) {
        next.excluded = true;
        next.ruleId = rule.id;
        if (!manual) next.category = rule.category;
        else if (e.category !== rule.category) result.keptManual++;
      } else if (e.ruleId && !manual) {
        // ルールが消えた・合わなくなった記録。ルールが付けたカテゴリのままなら「その他」に戻す
        next.category = 'その他';
      }
      if (next.excluded === e.excluded && next.ruleId === e.ruleId && next.category === e.category) continue;
      result.changed++;
      if (dryRun) continue;
      e.category = next.category;
      if (next.excluded) Object.assign(e, { excluded: true, ruleId: next.ruleId });
      else {
        delete e.excluded;
        delete e.ruleId;
      }
    }
    return result;
  }

  /** AIでカテゴリを付け直してよい記録（本人が決めたもの・ルールで決まったもの・メモが無いものは除く）。 */
  recategorizeTargets(): MoneyEntry[] {
    return Object.values(this.data.entries)
      .filter((e) => !isUserCategory(e) && !e.ruleId && Boolean(e.memo))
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
