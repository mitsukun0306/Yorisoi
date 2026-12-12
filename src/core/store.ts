import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Mention, MentionStatus, StoredMention } from './types.ts';

interface StoreData {
  version: 1;
  mentions: Record<string, StoredMention>;
  /**
   * 受信箱から削除したもののIDと、その元の日時。中身は残さない。
   * 同じものを次の取り込みでまた「新着」にしないために覚えておく。
   */
  removed?: Record<string, string>;
}

export interface StoreOptions {
  /** 「対応不要」にしたものを何件まで残すか（新しく対応不要にした順。超えた分は削除する）。未設定なら全部残す */
  keepIgnored?: number;
}

/**
 * 集めたメンションをJSONファイルに保存する小さなストア。
 * 自分用アプリなのでDBは使わず、ファイル1つで済ませる。
 */
export class MentionStore {
  private data: StoreData = { version: 1, mentions: {} };
  private readonly path: string;
  private readonly options: StoreOptions;

  constructor(path: string, options: StoreOptions = {}) {
    this.path = path;
    this.options = options;
  }

  async load(): Promise<void> {
    try {
      this.data = JSON.parse(await readFile(this.path, 'utf8')) as StoreData;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }

  async save(): Promise<void> {
    this.trimIgnored();
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.tmp`;
    await writeFile(tmp, JSON.stringify(this.data, null, 2), 'utf8');
    await rename(tmp, this.path);
  }

  /** 未保存のメンションだけを追加し、追加したものを返す。 */
  addNew(mentions: Mention[], now = new Date()): StoredMention[] {
    const added: StoredMention[] = [];
    for (const m of mentions) {
      if (this.data.mentions[m.id] || this.data.removed?.[m.id]) continue;
      const stored: StoredMention = { ...m, status: 'new', fetchedAt: now.toISOString() };
      this.data.mentions[m.id] = stored;
      added.push(stored);
    }
    return added;
  }

  /** すでに取り込んだことがあるか（削除済みのものも含む）。 */
  has(id: string): boolean {
    return this.data.mentions[id] !== undefined || this.data.removed?.[id] !== undefined;
  }

  /** 「対応不要」が上限を超えていたら、古く対応不要にしたものから削除する。消した件数を返す。 */
  trimIgnored(): number {
    const keep = this.options.keepIgnored;
    if (keep === undefined) return 0;
    const ignored = Object.values(this.data.mentions)
      .filter((m) => m.status === 'ignored')
      .sort((a, b) => (b.statusAt ?? '').localeCompare(a.statusAt ?? '') || b.createdAt.localeCompare(a.createdAt));
    const extra = ignored.slice(keep);
    for (const m of extra) {
      (this.data.removed ??= {})[m.id] = m.createdAt;
      delete this.data.mentions[m.id];
    }
    return extra.length;
  }

  get(id: string): StoredMention | undefined {
    return this.data.mentions[id];
  }

  /** IDの前方一致でも探せるようにする（CLIで短く打てるように）。 */
  find(idOrPrefix: string): StoredMention | undefined {
    const exact = this.get(idOrPrefix);
    if (exact) return exact;
    const hits = this.list().filter((m) => m.id.startsWith(idOrPrefix));
    return hits.length === 1 ? hits[0] : undefined;
  }

  list(filter?: { status?: MentionStatus[] }): StoredMention[] {
    return Object.values(this.data.mentions)
      .filter((m) => !filter?.status || filter.status.includes(m.status))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  setStatus(id: string, status: MentionStatus, now = new Date()): void {
    const m = this.data.mentions[id];
    if (!m) throw new Error(`メンションが見つかりません: ${id}`);
    m.status = status;
    m.statusAt = now.toISOString();
  }

  /** 指定した日時より古いものを消し、消した件数を返す。 */
  prune(before: Date): number {
    const cutoff = before.toISOString();
    let removed = 0;
    for (const [id, m] of Object.entries(this.data.mentions)) {
      if (m.createdAt < cutoff) {
        delete this.data.mentions[id];
        removed++;
      }
    }
    // 削除済みの覚え書きも、取り込みの対象期間を過ぎたらもう要らない
    for (const [id, createdAt] of Object.entries(this.data.removed ?? {})) {
      if (createdAt < cutoff) delete this.data.removed![id];
    }
    return removed;
  }

  recordReply(id: string, text: string, by: 'manual' | 'rule', now = new Date()): void {
    const m = this.data.mentions[id];
    if (!m) throw new Error(`メンションが見つかりません: ${id}`);
    m.status = 'replied';
    m.reply = { text, sentAt: now.toISOString(), by };
  }
}
