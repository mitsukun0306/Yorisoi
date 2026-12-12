import type { BrowserContext } from 'playwright-core';

/**
 * Yorisoi 専用のブラウザ（PCに入っている Edge / Chrome を、普段のものとは別のプロフィールで使う）で
 * Slack にログインするための補助。
 *
 * - パスワードは Yorisoi に保存しない。ログインは Slack の画面で本人が行う（2段階認証やSSOもそのまま使える）。
 * - ログインはプロフィール（data/slack-browser）に残り、以降は SlackBrowserAdapter がその
 *   ブラウザをサーバー上で動かして集約・返信する。
 */
export interface ExtractOptions {
  profileDir: string;
  /** true: 画面を出さない（自動更新用） / false: ログイン画面を出す（初回用） */
  headless: boolean;
  /** 使うワークスペースの名前かドメイン（複数ある場合） */
  team?: string;
  /** ログインを待つ時間 */
  timeoutMs: number;
  /** テスト用 */
  url?: string;
  executablePath?: string;
}

export interface LocalTeam {
  name?: string;
  domain?: string;
  url?: string;
  token?: string;
}

/** Slack クライアントが localStorage に持っているワークスペース一覧（とトークン）を読む。 */
export async function readSlackTeams(page: {
  evaluate: (fn: () => unknown) => Promise<unknown>;
}): Promise<LocalTeam[]> {
  return (await page
    .evaluate(() => {
      try {
        const raw = localStorage.getItem('localConfig_v2');
        return raw ? Object.values((JSON.parse(raw).teams ?? {}) as Record<string, unknown>) : [];
      } catch {
        return [];
      }
    })
    .catch(() => [])) as LocalTeam[];
}

export function pickTeam(teams: LocalTeam[], wanted?: string): LocalTeam | undefined {
  const withToken = teams.filter((t) => t.token?.startsWith('xoxc-'));
  if (!wanted) return withToken.length === 1 ? withToken[0] : undefined;
  const w = wanted.toLowerCase();
  return withToken.find((t) => [t.name, t.domain, t.url].some((v) => v?.toLowerCase().includes(w)));
}

export async function launchSlackContext(opts: {
  profileDir: string;
  headless: boolean;
  executablePath?: string;
}): Promise<BrowserContext> {
  const { chromium } = await import('playwright-core');
  const common = { headless: opts.headless, viewport: opts.headless ? { width: 1280, height: 800 } : null };
  if (opts.executablePath) {
    return chromium.launchPersistentContext(opts.profileDir, { ...common, executablePath: opts.executablePath });
  }
  // Windows には Edge が必ず入っているので、まず Edge、なければ Chrome を使う（ブラウザのダウンロードは不要）
  let lastError: unknown;
  for (const channel of ['msedge', 'chrome']) {
    try {
      return await chromium.launchPersistentContext(opts.profileDir, { ...common, channel });
    } catch (err) {
      lastError = err;
    }
  }
  throw new Error(`Edge も Chrome も起動できませんでした: ${(lastError as Error).message}`);
}

/** 画面を出してログインしてもらい、ログインできたワークスペース名を返す（プロフィールにログインが残る）。 */
export async function loginSlack(opts: ExtractOptions): Promise<string> {
  const context = await launchSlackContext(opts);
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(opts.url ?? 'https://app.slack.com/client', { waitUntil: 'domcontentloaded' });

    const deadline = Date.now() + opts.timeoutMs;
    let teams: LocalTeam[] = [];
    while (Date.now() < deadline) {
      teams = await readSlackTeams(page);
      if (teams.some((t) => t.token?.startsWith('xoxc-'))) break;
      await page.waitForTimeout(1500);
    }
    const team = pickTeam(teams, opts.team);
    if (!team) {
      const names = teams.filter((t) => t.token).map((t) => t.name ?? t.domain);
      if (names.length > 1) {
        throw new Error(`ワークスペースが複数あります（${names.join('、')}）。.env の SLACK_TEAM に使う名前を書いてください`);
      }
      throw new Error('Slack へのログインが確認できませんでした');
    }
    return team.name ?? team.domain ?? '';
  } finally {
    await context.close();
  }
}
