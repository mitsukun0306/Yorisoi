import type { MoneyEntry } from './store.ts';

/**
 * 記録の「数え方」を、設定（名前で決めるルール・自分の口座）から決める部分。
 * ここで付ける印（excluded / ruleId / transferAccountId / pairId / issue など）は、すべて設定から計算し直せる。
 */

/** 名前で決めるルール。メモ（摘要）に言葉が含まれる記録に、カテゴリと数え方を付ける。 */
export interface Rule {
  id: string;
  /** メモにこのどれかが含まれていたら当てはまる（表記ゆれは normalizeName で吸収） */
  keywords: string[];
  /** 当てはまった記録に付けるカテゴリ（例: 仕送り、仮想通貨投資） */
  category: string;
  /** 入金（income）に当てるか、出金（expense）に当てるか */
  applies: 'income' | 'expense';
  /** true なら、月の収入・支出の合計に数えず、別枠で表示する */
  exclude: boolean;
}

/** 自分の口座（銀行、PayPay など）。ここへの振込・チャージは支出ではなく「振替」として扱う。 */
export interface Account {
  id: string;
  name: string;
  /** 他の口座の明細で、この口座あての振込・チャージがどう書かれるか（例: PayPay、ペイペイ） */
  keywords: string[];
}

/** 振替の突き合わせで見つかった問題。画面に「確認が必要」として出す。 */
export type TransferIssue =
  /** 振替だが、どの口座あてか分からない（自分の口座に登録が無い） */
  | 'unknown-destination'
  /** 振り込み先の口座の明細が、その時期の分まだ読み込まれていない */
  | 'no-destination-statement'
  /** 振り込み先の明細はあるが、対応する入金が見つからない */
  | 'no-matching-deposit'
  /** 振替の入金だが、出どころの出金が見つからない */
  | 'unknown-source';

export const TRANSFER_CATEGORY = '振替';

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

const includesAny = (memo: string | undefined, keywords: string[]): boolean => {
  if (!memo) return false;
  const m = normalizeName(memo);
  return keywords.some((k) => m.includes(normalizeName(k)));
};

/**
 * カテゴリを本人が決めた記録か。更新（ルールやAIでの付け直し）で上書きしてはいけないものの目印。
 * categoryBy が無い古い記録は、手入力か、あとから直したものを本人が決めたとみなす。
 */
export function isUserCategory(e: MoneyEntry): boolean {
  if (e.categoryBy) return e.categoryBy === 'user';
  return e.updatedAt !== undefined || e.source !== 'import';
}

export function matchRule(e: Pick<MoneyEntry, 'type' | 'memo'>, rules: Rule[]): Rule | undefined {
  return rules.find((r) => r.applies === e.type && includesAny(e.memo, r.keywords));
}

/** 出金のメモから、自分のどの口座あての振替かを探す。その明細自身の口座は除く。 */
export function matchAccount(e: Pick<MoneyEntry, 'type' | 'memo' | 'accountId'>, accounts: Account[]): Account | undefined {
  if (e.type !== 'expense') return undefined;
  return accounts.find((a) => a.id !== e.accountId && includesAny(e.memo, a.keywords));
}

/**
 * 1件の記録に、ルールと自分の口座を当てはめる（カテゴリと数え方を決める）。
 * 本人が決めたカテゴリは変えない。変えなかった（ルールと違うカテゴリのままにした）ときは true を返す。
 */
export function deriveOne(e: MoneyEntry, rules: Rule[], accounts: Account[]): boolean {
  const user = isUserCategory(e);
  // ルールが付ける前のカテゴリ。ルールが外れたときに、ここへ戻す
  const legacyRuled = e.categoryBy === undefined && e.ruleId !== undefined;
  const base = user ? e.category : e.categoryBy === 'rule' || legacyRuled ? (e.baseCategory ?? 'その他') : e.category;

  delete e.excluded;
  delete e.ruleId;
  delete e.transferAccountId;
  delete e.transferIn;
  delete e.pairId;
  delete e.issue;

  let derived: string | undefined;
  const account = matchAccount(e, accounts);
  const rule = account ? undefined : matchRule(e, rules);
  if (account) {
    // 自分の口座あて: 支出には数えない。実際の使い道は、振り込み先の明細のほうで数える
    e.transferAccountId = account.id;
    e.excluded = true;
    derived = TRANSFER_CATEGORY;
  } else if (rule) {
    e.ruleId = rule.id;
    if (rule.exclude) e.excluded = true;
    derived = rule.category;
  }

  if (user) return derived !== undefined && derived !== e.category;
  if (derived !== undefined) {
    e.category = derived;
    e.categoryBy = 'rule';
    e.baseCategory = base;
  } else {
    e.category = base;
    if (e.categoryBy === 'rule' || legacyRuled) e.categoryBy = 'ai';
    delete e.baseCategory;
  }
  return false;
}

const dayDiff = (a: string, b: string): number => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

/** 振替の入金が、出金の何日前から何日後までに記録されていれば同じものとみなすか */
const PAIR_DAYS_BEFORE = 1;
const PAIR_DAYS_AFTER = 3;
/** 振り込み先の明細に、この日数以内の記録があれば「その時期の明細は読み込み済み」とみなす */
const STATEMENT_WINDOW_DAYS = 15;

/**
 * 自分の口座あての振替を、振り込み先の口座の明細にある入金と突き合わせる。
 * 対になった入金は収入に数えない。対が見つからないもの・行き先が分からないものには issue を付ける。
 * 記録が増えたり減ったりするたびに、全体でやり直す。
 */
export function linkTransfers(entries: MoneyEntry[], accounts: Account[]): void {
  for (const e of entries) {
    delete e.pairId;
    delete e.issue;
    if (e.transferIn) {
      delete e.transferIn;
      delete e.excluded;
      delete e.transferAccountId;
    }
  }
  const known = new Set(accounts.map((a) => a.id));
  const outs = entries
    .filter((e) => e.type === 'expense' && e.transferAccountId !== undefined && known.has(e.transferAccountId))
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt.localeCompare(b.createdAt));

  for (const out of outs) {
    let best: MoneyEntry | undefined;
    for (const inc of entries) {
      if (inc.type !== 'income' || inc.accountId !== out.transferAccountId || inc.amount !== out.amount || inc.pairId || inc.ruleId) continue;
      const diff = dayDiff(inc.date, out.date);
      if (diff < -PAIR_DAYS_BEFORE || diff > PAIR_DAYS_AFTER) continue;
      if (!best || Math.abs(diff) < Math.abs(dayDiff(best.date, out.date))) best = inc;
    }
    if (best) {
      out.pairId = best.id;
      best.pairId = out.id;
      best.transferIn = true;
      best.excluded = true;
      if (out.accountId) best.transferAccountId = out.accountId;
    } else {
      const hasStatement = entries.some((e) => e.accountId === out.transferAccountId && Math.abs(dayDiff(e.date, out.date)) <= STATEMENT_WINDOW_DAYS);
      out.issue = hasStatement ? 'no-matching-deposit' : 'no-destination-statement';
    }
  }

  for (const e of entries) {
    if (e.category !== TRANSFER_CATEGORY || e.pairId || e.ruleId) continue;
    if (e.type === 'expense' && !e.transferAccountId) {
      // 振替とされているが行き先が分からない。判断できないので、支出に数えたままにして知らせる
      e.issue = 'unknown-destination';
    } else if (e.type === 'income') {
      // 振替の入金は収入ではないので数えない。ただし出どころが確かめられていないので知らせる
      e.issue = 'unknown-source';
      e.transferIn = true;
      e.excluded = true;
    }
  }
}
