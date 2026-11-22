import { updateEnvFile } from '../env-file.ts';
import { loginSlack } from './slack-session.ts';

/**
 * Yorisoi 専用のブラウザで Slack にログインする（初回とログインし直すとき用）。
 * 使い方: npm.cmd run auth:slack → 開いたブラウザで Slack にログイン → 自動で閉じる。
 *
 * ログインは Slack の画面で本人が行い、そのログインは専用プロフィール（data/slack-browser）に残る。
 * 以降は Yorisoi がそのブラウザをサーバー上で動かして集約・返信する（トークンやパスワードは .env に保存しない）。
 */
async function main(): Promise<void> {
  const profileDir = process.env.SLACK_BROWSER_PROFILE || 'data/slack-browser';
  console.log('Yorisoi 専用のブラウザで Slack を開きます。ワークスペースにログインしてください（10分以内）。');
  console.log('ログインが終わると、ブラウザは自動で閉じます。');
  const teamName = await loginSlack({
    profileDir,
    headless: false,
    team: process.env.SLACK_TEAM || undefined,
    timeoutMs: 10 * 60_000,
  });
  await updateEnvFile('.env', { SLACK_BROWSER: '1' });
  console.log(`✅ Slack（${teamName}）にログインしました。npm.cmd start で起動し直してください。`);
}

main().catch((err) => {
  console.error(`エラー: ${(err as Error).message}`);
  process.exit(1);
});
