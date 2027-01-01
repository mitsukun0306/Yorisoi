import { RECATEGORIZE_CHUNK, type Recategorizer } from './analyze.ts';
import type { MoneyStore } from './store.ts';

/**
 * 「今の記録を更新する」ボタンの中身。
 *
 * 記録の見え方や数え方に関わる設定（ルール、カテゴリ、AIへの指示など）を変えたら、
 * このボタン1つで、すでにある記録にも反映できるようにしておく。
 * そういう設定を新しく足すときは、ここに手順を1つ足すこと（planUpdate と runUpdate の両方）。
 *
 * 守ること:
 * - 本人が決めたカテゴリ（isUserCategory）は上書きしない。
 * - 外にデータを送る・お金がかかる手順は、本人が選んだときだけ動かし、先に件数と料金の目安を見せる。
 */

export interface UpdatePlan {
  /** 設定（名前で決めるルール・自分の口座）の当てはめ直しと、振替の突き合わせで変わる件数 */
  changed: number;
  /** 本人が決めたカテゴリなので、そのままにする件数 */
  keptManual: number;
  ai: {
    /** AIでの付け直しが使えるか（APIキーがあるか） */
    available: boolean;
    /** 付け直しの対象になる件数（AIに送る件数） */
    targets: number;
    /** 料金の目安（円）。初期設定のモデルでの概算で、実際の請求額とは違うことがある */
    estimateYen: number;
  };
}

export interface UpdateResult {
  changed: number;
  keptManual: number;
  /** AIに送った件数（AIでの付け直しを選ばなかったときは 0） */
  aiTargets: number;
  /** AIの付け直しでカテゴリが変わった件数 */
  aiChanged: number;
}

/** 1件あたり約0.2円＋1回のやり取りごとに約3円、という粗い見積もり（claude-opus-5-6 の料金から概算）。 */
export function estimateYen(targets: number): number {
  return targets === 0 ? 0 : Math.ceil(targets * 0.2 + Math.ceil(targets / RECATEGORIZE_CHUNK) * 3);
}

/** 更新すると何が起きるかを、書き換えずに調べる。 */
export function planUpdate(money: MoneyStore, recategorize?: Recategorizer): UpdatePlan {
  const targets = recategorize ? money.recategorizeTargets().length : 0;
  return { ...money.reapplyRules(true), ai: { available: Boolean(recategorize), targets, estimateYen: estimateYen(targets) } };
}

/** 更新を実行する。AIでの付け直しは、options.ai が true のときだけ。 */
export async function runUpdate(money: MoneyStore, options: { ai: boolean; recategorize?: Recategorizer }): Promise<UpdateResult> {
  // 手順1: 名前で決めるルール・自分の口座の当てはめ直しと、振替の突き合わせ（アプリの中だけで終わる。無料）
  const rules = money.reapplyRules();
  const result: UpdateResult = { ...rules, aiTargets: 0, aiChanged: 0 };

  // 手順2: AIでカテゴリを付け直す（メモと金額をAIに送る。有料）
  if (options.ai && options.recategorize) {
    const targets = money.recategorizeTargets();
    if (targets.length > 0) {
      const categories = await options.recategorize(
        targets.map((e) => ({ type: e.type, amount: e.amount, memo: e.memo ?? '', category: e.category })),
        { categories: { expense: money.categoryChoices('expense'), income: money.categoryChoices('income') } },
      );
      const byId = new Map<string, string>();
      targets.forEach((e, i) => {
        const c = categories[i];
        if (c) byId.set(e.id, c);
      });
      result.aiTargets = targets.length;
      result.aiChanged = money.applyCategories(byId);
      // AIが「振替」に変えたものがあるかもしれないので、振替の突き合わせをやり直す
      money.relink();
    }
  }
  return result;
}
