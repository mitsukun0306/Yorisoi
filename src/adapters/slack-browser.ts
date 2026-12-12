import type { BrowserContext, Page } from 'playwright-core';
import type { Mention, SnsAdapter } from '../core/types.ts';
import { launchSlackContext, pickTeam, readSlackTeams } from '../auth/slack-session.ts';
import { collectSlackMentions, sendSlackReply, type SlackCall, type SlackResponse } from './slack.ts';

/**
 * アプリを追加できないワークスペース向けの、ブラウザを使ったSlack連携。
 *
 * 本人がログインした本物のブラウザ（Yorisoi専用プロフィール）をサーバー上で動かし、
 * その Slack クライアントの「中から」Slack の Web API を呼ぶ。つまり、Slack から見ると
 * ふだんブラウザで使っているのと同じアクセスになる（名乗りを偽ったり、ログイン情報を外に持ち出したりしない）。
 *
 * - ログインは Slack の画面で本人が行う（npm run auth:slack）。パスワードは保存しない。
 * - 本物のブラウザのUIを操作する方式なので、Slack の変更で動かなくなることがある。
 *   長く安定して使うなら、管理者にアプリ（setup/slack-app-manifest.json）を承認してもらう方が良い。
 */
export interface SlackBrowserOptions {
  profileDir: string;
  dmLimit: number;
  /** ワークスペースが複数あるときに使う名前かドメイン */
  team?: string;
  /** 既定は画面を出さない。デバッグ時だけ false */
  headless?: boolean;
  /** テスト用 */
  executablePath?: string;
  clientUrl?: string;
}

export class SlackBrowserAdapter implements SnsAdapter {
  readonly platform = 'slack' as const;
  private readonly opts: SlackBrowserOptions;
  private context?: BrowserContext;
  private call?: SlackCall;
  /** テスト用に、ブラウザの代わりの transport を差し込める */
  private readonly injected?: SlackCall;

  constructor(opts: SlackBrowserOptions, injectedCall?: SlackCall) {
    this.opts = opts;
    this.injected = injectedCall;
  }

  private async transport(): Promise<SlackCall> {
    if (this.injected) return this.injected;
    if (this.call) return this.call;

    const context = await launchSlackContext({
      profileDir: this.opts.profileDir,
      headless: this.opts.headless ?? true,
      executablePath: this.opts.executablePath,
    });
    this.context = context;
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(this.opts.clientUrl ?? 'https://app.slack.com/client', { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});

    const team = await this.waitForTeam(page);
    // トークンはそのワークスペース自身のホストでしか通らない（app.slack.com は入口）。
    // localStorage はオリジンごとに別なので、ワークスペースのホストに移ってトークンを読み直す。
    const current = new URL(page.url()).origin;
    const teamOrigin = team.url ? new URL(team.url).origin : current;
    let token = team.token!;
    if (teamOrigin !== current) {
      await page.goto(`${teamOrigin}/`, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => {});
      token = pickTeam(await this.readTeamsRetry(page), this.opts.team)?.token ?? token;
    }
    this.call = (method, params = {}) => this.pageCall(page, token, method, params);
    return this.call;
  }

  private async readTeamsRetry(page: Page) {
    let teams = await readSlackTeams(page);
    for (let i = 0; i < 8 && !teams.some((t) => t.token?.startsWith('xoxc-')); i++) {
      await page.waitForTimeout(1000);
      teams = await readSlackTeams(page);
    }
    return teams;
  }

  private async waitForTeam(page: Page) {
    const teams = await this.readTeamsRetry(page);
    const team = pickTeam(teams, this.opts.team);
    if (!team) {
      await this.close();
      const names = teams.filter((t) => t.token).map((t) => t.name ?? t.domain);
      throw new Error(
        names.length > 1
          ? `Slack のワークスペースが複数あります（${names.join('、')}）。.env の SLACK_TEAM に使う名前を書いてください`
          : 'Slack にログインできていません。npm.cmd run auth:slack でログインし直してください',
      );
    }
    return team;
  }

  /** Slack クライアントのページの中から、その API を呼ぶ（ブラウザ本来のアクセスとして実行される）。 */
  private async pageCall<T extends SlackResponse>(
    page: Page,
    token: string,
    method: string,
    params: Record<string, string>,
  ): Promise<T> {
    const res = (await page.evaluate(
      async ({ method, params, token }) => {
        const body = new URLSearchParams({ ...params, token });
        const r = await fetch(`/api/${method}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        });
        return (await r.json()) as { ok: boolean; error?: string };
      },
      { method, params, token },
    )) as T;
    if (!res.ok) {
      const expired = res.error === 'invalid_auth' || res.error === 'not_authed';
      throw new Error(`Slack ${method}: ${res.error}${expired ? '（ログインが切れています。npm.cmd run auth:slack で入り直してください）' : ''}`);
    }
    return res;
  }

  async fetchMentions(): Promise<Mention[]> {
    return collectSlackMentions(await this.transport(), this.opts.dmLimit);
  }

  async reply(mention: Mention, text: string): Promise<void> {
    return sendSlackReply(await this.transport(), mention, text);
  }

  async close(): Promise<void> {
    const ctx = this.context;
    this.context = undefined;
    this.call = undefined;
    await ctx?.close().catch(() => {});
  }
}
