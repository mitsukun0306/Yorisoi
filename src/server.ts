import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import type { MentionStore } from './core/store.ts';
import type { Yorisoi } from './core/yorisoi.ts';
import { AnalyzeError, MAX_FILE_BYTES, type Analyzer, type Recategorizer } from './money/analyze.ts';
import { planUpdate, runUpdate } from './money/update.ts';
import { MoneyInputError, isValidMonth, type MoneyStore } from './money/store.ts';
import type { InAppNotifier } from './notifiers/in-app.ts';
import type { PushNotifier } from './notifiers/push.ts';

export interface ServerDeps {
  app: Yorisoi;
  store: MentionStore;
  inApp: InAppNotifier;
  /** アプリを閉じていても届く通知（Web Push）。無ければ画面を開いている間だけ通知する */
  push?: PushNotifier;
  /** 収入・支出の記録（資金管理）。無ければ「お金」の画面は出さない */
  money?: MoneyStore;
  /** 明細ファイルをAIで解析する仕組み。無ければ（APIキーが未設定なら）読み込みは使えない */
  analyze?: Analyzer;
  /** 記録のカテゴリをAIで付け直す仕組み。無ければ、更新ボタンはルールの反映だけを行う */
  recategorize?: Recategorizer;
  /** 設定されていれば、すべてのAPIでこの合言葉を求める */
  accessToken?: string;
  /**
   * 開発部に回せるお金（使える残り − これからの生活費の予想）の金額だけを外（ITOUCentral）に渡す入口（GET /api/funds）専用の合言葉。
   * 無ければ、その入口は閉じたまま。この合言葉では、ほかのAPI（受信箱・お金の記録）は開けない。
   */
  fundsToken?: string;
  /** 今日の日付（YYYY-MM-DD）。テスト用。無ければ日本時間の今日 */
  today?: () => string;
  /** 有効になっているサービスの名前（画面の表示用） */
  platforms: string[];
  publicDir: string;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

/** インターネットに公開しても安全側に倒すためのヘッダー（他サイトへの埋め込みや、URLの漏れを防ぐ） */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
  res.end(JSON.stringify(body));
}

async function readJson(req: IncomingMessage, limit = 1_000_000): Promise<Record<string, unknown>> {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > limit) throw new HttpError(413, '大きすぎます');
  }
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
  } catch {
    throw new HttpError(400, 'JSONが不正です');
  }
}

const sameToken = (given: string, token: string): boolean => {
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** 日本時間の今日（YYYY-MM-DD）。サーバーの時刻（UTC）のままだと、朝9時まで前の日になる */
const todayInJapan = (): string => new Date(Date.now() + 9 * 3_600_000).toISOString().slice(0, 10);

function authorized(req: IncomingMessage, url: URL, token?: string): boolean {
  if (!token) return true;
  // URLに合言葉を載せるのは、ヘッダーを付けられない新着の受信（EventSource）だけに限る（URLはログに残りやすいため）
  const fromQuery = url.pathname === '/api/events' ? url.searchParams.get('token') : null;
  const given = req.headers.authorization?.replace(/^Bearer /, '') ?? fromQuery ?? '';
  return sameToken(given, token);
}

/** Yorisoiアプリ（画面とAPI）のHTTPサーバーを作る。 */
export function createAppServer(deps: ServerDeps): Server {
  const { app, store, inApp } = deps;
  let syncing: Promise<unknown> | undefined;
  let analyzing = false;

  const routes = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/api/status' && method === 'GET') {
      return send(res, 200, { platforms: deps.platforms, push: Boolean(deps.push), money: Boolean(deps.money), moneyImport: Boolean(deps.money && deps.analyze) });
    }

    if (path === '/api/push/key' && method === 'GET') {
      if (!deps.push) throw new HttpError(404, 'プッシュ通知は使えません');
      return send(res, 200, { publicKey: deps.push.publicKey });
    }

    if (path.startsWith('/api/push/') && method === 'POST') {
      if (!deps.push) throw new HttpError(404, 'プッシュ通知は使えません');
      const body = await readJson(req);
      if (path === '/api/push/subscribe') {
        try {
          await deps.push.subscribe(body.subscription, typeof body.origin === 'string' ? body.origin : undefined);
        } catch (err) {
          throw new HttpError(400, (err as Error).message);
        }
        return send(res, 200, { ok: true });
      }
      if (path === '/api/push/unsubscribe') {
        if (typeof body.endpoint === 'string') await deps.push.unsubscribe(body.endpoint);
        return send(res, 200, { ok: true });
      }
      if (path === '/api/push/test') {
        if (deps.push.count === 0) throw new HttpError(400, 'この端末で「通知をオン」にしてから試してください');
        try {
          return send(res, 200, await deps.push.send({ title: 'Yorisoi', body: '通知のテストです。届いていれば設定は完了です。' }));
        } catch (err) {
          throw new HttpError(502, (err as Error).message);
        }
      }
    }

    if (path === '/api/mentions' && method === 'GET') {
      const all = url.searchParams.get('status') === 'all';
      return send(res, 200, { mentions: store.list(all ? undefined : { status: ['new', 'notified'] }) });
    }

    if (path === '/api/sync' && method === 'POST') {
      // 同時に何度押されても同期は1回だけ走らせる
      syncing ??= app.sync().finally(() => (syncing = undefined));
      const r = (await syncing) as Awaited<ReturnType<Yorisoi['sync']>>;
      return send(res, 200, { added: r.added.length, errors: r.errors, autoReplies: r.autoReplies });
    }

    if (path === '/api/mentions/bulk-ignore' && method === 'POST') {
      // 画面に出ていたものをまとめて「対応不要」にする。未返信のものだけが対象
      const { ids } = await readJson(req);
      if (!Array.isArray(ids)) throw new HttpError(400, '対象が指定されていません');
      let count = 0;
      for (const id of ids) {
        const m = typeof id === 'string' ? store.get(id) : undefined;
        if (!m || (m.status !== 'new' && m.status !== 'notified')) continue;
        store.setStatus(m.id, 'ignored');
        count++;
      }
      if (count > 0) await store.save();
      return send(res, 200, { count });
    }

    const action = path.match(/^\/api\/mentions\/([^/]+)\/(reply|ignore|reopen|done)$/);
    if (action && method === 'POST') {
      const id = decodeURIComponent(action[1]);
      const m = store.get(id);
      if (!m) throw new HttpError(404, 'メッセージが見つかりません');
      if (action[2] === 'reply') {
        const { text } = await readJson(req);
        if (typeof text !== 'string' || !text.trim()) throw new HttpError(400, '返信文を入力してください');
        try {
          await app.sendReply(id, text.trim());
        } catch (err) {
          throw new HttpError(502, `返信できませんでした: ${(err as Error).message}`);
        }
      } else {
        // done: 元のサービスで返信を済ませたものを「返信済み」にする
        const next = { ignore: 'ignored', reopen: 'notified', done: 'replied' } as const;
        store.setStatus(id, next[action[2] as keyof typeof next]);
      }
      await store.save();
      return send(res, 200, { mention: store.get(id) });
    }

    if (path.startsWith('/api/money')) {
      const money = deps.money;
      if (!money) throw new HttpError(404, '資金管理は使えません');
      try {
        if (path === '/api/money' && method === 'GET') {
          const month = url.searchParams.get('month') ?? '';
          if (!isValidMonth(month)) throw new HttpError(400, '月の指定が正しくありません');
          const today = /^\d{4}-\d{2}-\d{2}$/.test(url.searchParams.get('today') ?? '') ? url.searchParams.get('today')! : new Date().toISOString().slice(0, 10);
          return send(res, 200, {
            month,
            entries: money.list(month),
            summary: money.summary(month),
            monthlyBudget: money.monthlyBudget,
            rules: money.rules,
            accounts: money.accounts,
            issues: money.issues(),
            payslips: money.payslips(month),
            withholdings: money.withholdings,
            payday: money.payday,
            // 日付は端末の時刻で決める（サーバーの時刻だと、時差で前の日になることがある）
            plan: money.plan(today),
            // ITOUCentral に渡している金額（使える残り − これからの生活費の予想）と、その内訳（内訳はこの画面だけ。外には金額と期間しか渡さない）
            surplus: money.surplusDetail(today),
            surplusShared: Boolean(deps.fundsToken),
            livingEstimate: money.livingEstimate,
            categories: { expense: money.categoryChoices('expense'), income: money.categoryChoices('income') },
          });
        }
        if (path === '/api/money/import/analyze' && method === 'POST') {
          if (!deps.analyze) throw new HttpError(404, '明細の読み込みは、AIのAPIキーを設定すると使えます');
          // ファイルは base64 で届くので、元の大きさの約1.4倍まで受け付ける
          const body = await readJson(req, Math.ceil(MAX_FILE_BYTES * 1.4) + 10_000);
          if (typeof body.name !== 'string' || typeof body.data !== 'string') throw new HttpError(400, 'ファイルが届いていません');
          // 解析は時間もお金もかかるので、同時には1つだけにする（連打や二重送信で費用が膨らまないように）
          if (analyzing) throw new HttpError(429, 'いま別の明細を解析中です。終わってからもう一度試してください');
          analyzing = true;
          try {
            const result = await deps.analyze(
              { name: body.name.slice(0, 200), mime: typeof body.mime === 'string' ? body.mime : '', data: Buffer.from(body.data, 'base64') },
              {
                categories: { expense: money.categoryChoices('expense'), income: money.categoryChoices('income') },
                today: typeof body.today === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(body.today) ? body.today : new Date().toISOString().slice(0, 10),
              },
            );
            return send(res, 200, {
              note: result.note,
              dropped: result.dropped,
              // 支給日が書かれていない給与明細には、同じ金額の入金がある日を参考として付ける（支給日とは決めつけない）
              payslips: (result.payslips ?? []).map((p) => {
                if (p.payDate) return p;
                const guess = money.guessPayDate(p);
                return { ...p, ...(guess ? { payDate: guess, payDateFromRule: true } : {}), depositDates: money.depositDatesFor(p.net) };
              }),
              withholdings: result.withholdings ?? [],
              candidates: result.candidates.map((c) => {
                // いまの設定（名前で決めるルール・自分の口座）を当てはめるとどうなるかを、候補の段階で見せる
                const p = money.preview(c);
                return { ...c, category: p.category, ...(p.excluded ? { excluded: true } : {}), ...(p.transfer ? { transfer: true } : {}), duplicate: money.hasSimilar(c) };
              }),
            });
          } catch (err) {
            if (err instanceof AnalyzeError) throw new HttpError(err.status, err.message);
            throw err;
          } finally {
            analyzing = false;
          }
        }
        if (path === '/api/money/entries/bulk' && method === 'POST') {
          const { entries, accountId } = await readJson(req);
          if (!Array.isArray(entries) || entries.length === 0) throw new HttpError(400, '記録するものが選ばれていません');
          const added = money.addMany(entries as Record<string, unknown>[], typeof accountId === 'string' && accountId ? accountId : undefined);
          await money.save();
          return send(res, 201, { count: added.length, adopted: money.lastAdopted });
        }
        if (path === '/api/money/documents' && method === 'POST') {
          const result = money.addDocuments(await readJson(req));
          await money.save();
          return send(res, 201, result);
        }
        const docId = path.match(/^\/api\/money\/(payslips|withholdings)\/([^/]+)$/);
        if (docId && method === 'DELETE') {
          const id = decodeURIComponent(docId[2]);
          if (!(docId[1] === 'payslips' ? money.removePayslip(id) : money.removeWithholding(id))) throw new HttpError(404, '記録が見つかりません');
          await money.save();
          return send(res, 200, { ok: true });
        }
        if (path === '/api/money/entries' && method === 'POST') {
          const entry = money.add(await readJson(req));
          await money.save();
          return send(res, 201, { entry });
        }
        if (path === '/api/money/rules' && method === 'POST') {
          const rule = money.addRule(await readJson(req));
          await money.save();
          return send(res, 201, { rule });
        }
        const ruleId = path.match(/^\/api\/money\/rules\/([^/]+)$/);
        if (ruleId && method === 'DELETE') {
          if (!money.removeRule(decodeURIComponent(ruleId[1]))) throw new HttpError(404, 'ルールが見つかりません');
          await money.save();
          return send(res, 200, { ok: true });
        }
        if (path === '/api/money/accounts' && method === 'POST') {
          const account = money.addAccount(await readJson(req));
          await money.save();
          return send(res, 201, { account });
        }
        const accountId = path.match(/^\/api\/money\/accounts\/([^/]+)$/);
        if (accountId && method === 'DELETE') {
          if (!money.removeAccount(decodeURIComponent(accountId[1]))) throw new HttpError(404, '口座が見つかりません');
          await money.save();
          return send(res, 200, { ok: true });
        }
        if (path === '/api/money/reapply' && method === 'POST') {
          // 「今の記録を更新する」。dryRun: true なら、何が起きるかを調べるだけ（書き換えない・AIにも送らない）
          const { dryRun, ai } = await readJson(req);
          if (dryRun === true) return send(res, 200, planUpdate(money, deps.recategorize));
          const useAi = ai === true && Boolean(deps.recategorize);
          if (useAi && analyzing) throw new HttpError(429, 'いまAIが別の処理をしています。終わってからもう一度試してください');
          if (useAi) analyzing = true;
          try {
            const result = await runUpdate(money, { ai: useAi, recategorize: deps.recategorize });
            return send(res, 200, result);
          } catch (err) {
            if (err instanceof AnalyzeError) throw new HttpError(err.status, err.message);
            throw err;
          } finally {
            if (useAi) analyzing = false;
            // 途中でAIが失敗しても、先に済んだルールの反映は保存する
            await money.save();
          }
        }
        if (path === '/api/money/payday' && method === 'PUT') {
          const { payday } = await readJson(req);
          money.setPayday(payday ?? null);
          await money.save();
          return send(res, 200, { payday: money.payday });
        }
        if (path === '/api/money/surplus-start' && method === 'PUT') {
          const { month } = await readJson(req);
          money.setSurplusStart(month);
          await money.save();
          return send(res, 200, { surplusStart: money.surplusStart });
        }
        if (path === '/api/money/living-estimate' && method === 'PUT') {
          const { amount } = await readJson(req);
          money.setLivingEstimate(amount ?? null);
          await money.save();
          return send(res, 200, { livingEstimate: money.livingEstimate });
        }
        if (path === '/api/money/budget' && method === 'PUT') {
          const { amount } = await readJson(req);
          money.setMonthlyBudget(amount ?? null);
          await money.save();
          return send(res, 200, { monthlyBudget: money.monthlyBudget });
        }
        const one = path.match(/^\/api\/money\/entries\/([^/]+)$/);
        if (one && (method === 'PUT' || method === 'DELETE')) {
          const id = decodeURIComponent(one[1]);
          if (method === 'DELETE') {
            if (!money.remove(id)) throw new HttpError(404, '記録が見つかりません');
            await money.save();
            return send(res, 200, { ok: true });
          }
          const entry = money.update(id, await readJson(req));
          if (!entry) throw new HttpError(404, '記録が見つかりません');
          await money.save();
          return send(res, 200, { entry });
        }
      } catch (err) {
        // 入力の誤りは、理由をそのまま画面に返す
        if (err instanceof MoneyInputError) throw new HttpError(400, err.message);
        throw err;
      }
    }

    if (path === '/api/events' && method === 'GET') {
      // 新着をリアルタイムで画面に届ける（Server-Sent Events）
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(': connected\n\n');
      const off = inApp.subscribe((mentions) => res.write(`event: mentions\ndata: ${JSON.stringify(mentions)}\n\n`));
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => {
        off();
        clearInterval(ping);
      });
      return;
    }

    throw new HttpError(404, '見つかりません');
  };

  const serveStatic = async (res: ServerResponse, url: URL): Promise<void> => {
    const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const file = normalize(join(deps.publicDir, rel));
    if (!file.startsWith(normalize(deps.publicDir))) throw new HttpError(404, '見つかりません');
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache', ...SECURITY_HEADERS });
      res.end(body);
    } catch {
      throw new HttpError(404, '見つかりません');
    }
  };

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      // クラウドの死活確認用。中身は何も返さないので合言葉は求めない
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (!url.pathname.startsWith('/api/')) return await serveStatic(res, url);
      if (url.pathname === '/api/funds') {
        // 外（ITOUCentral）に渡すのは、使える残り − これからの生活費の予想 の金額と期間だけ。収入・支出の内訳や明細は返さない。
        // 専用の合言葉だけを受け付ける（アプリの合言葉とは別。設定が無ければ入口ごと閉じる）
        if (!deps.fundsToken || !deps.money) throw new HttpError(404, '見つかりません');
        if (req.method !== 'GET') throw new HttpError(405, 'GET だけ使えます');
        const given = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? '';
        if (!sameToken(given, deps.fundsToken)) return send(res, 401, { error: '合言葉が違います' });
        return send(res, 200, deps.money.surplus((deps.today ?? todayInJapan)()));
      }
      if (!authorized(req, url, deps.accessToken)) {
        return send(res, 401, { error: '合言葉が違います', needsToken: true });
      }
      await routes(req, res, url);
    } catch (err) {
      const status = err instanceof HttpError ? err.status : 500;
      if (!res.headersSent) send(res, status, { error: (err as Error).message });
      else res.end();
    }
  });
}
