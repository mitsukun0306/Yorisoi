import { updateEnvFile } from '../env-file.ts';
import { extractSlackSession } from './slack-session.ts';

/**
 * Slack にログインして、Yorisoi が使うログイン情報を .env に保存する（初回とログインし直すとき用）。
 * 使い方: npm.cmd run auth:slack → 開いたブラウザで Slack にログイン → 自動で閉じる。
 */
async function main(): Promise<void> {
  const profileDir = process.env.SLACK_BROWSER_PROFILE || 'data/slack-browser';
  console.log('Yorisoi 専用のブラウザで Slack を開きます。ワークスペースにログインしてください（10分以内）。');
  console.log('ログインが終わると、ブラウザは自動で閉じます。');
  const session = await extractSlackSession({
    profileDir,
    headless: false,
    team: process.env.SLACK_TEAM || undefined,
    timeoutMs: 10 * 60_000,
  });
  await updateEnvFile('.env', {
    SLACK_USER_TOKEN: session.token,
    SLACK_SESSION_COOKIE: session.cookie,
    SLACK_AUTO_LOGIN: '1',
  });
  console.log(`✅ Slack（${session.teamName}）のログイン情報を .env に保存しました。npm.cmd start で起動し直してください。`);
  console.log('   今後ログイン情報が切れても、Yorisoi が自動で取り直します。');
}

main().catch((err) => {
  console.error(`エラー: ${(err as Error).message}`);
  process.exit(1);
});
