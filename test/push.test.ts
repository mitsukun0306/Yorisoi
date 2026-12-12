import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { PushNotifier, pushPayload } from '../src/notifiers/push.ts';
import { encryptPayload, generateVapidKeys, vapidAuthorization, type PushSubscription } from '../src/push/webpush.ts';
import type { Mention } from '../src/core/types.ts';
import { fakeFetch, tempFile } from './helpers.ts';

/** ブラウザ役：届け先の鍵を作り、受け取った暗号文を復号する（RFC 8291 の受信側）。 */
function fakeBrowser(endpoint = 'https://push.example/send/abc') {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const auth = randomBytes(16);
  const subscription: PushSubscription = {
    endpoint,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
  };
  const decrypt = (body: Buffer): string => {
    const salt = body.subarray(0, 16);
    assert.equal(body.readUInt32BE(16), 4096);
    const idLen = body.readUInt8(20);
    const asPublic = body.subarray(21, 21 + idLen);
    const cipherText = body.subarray(21 + idLen);
    const shared = ecdh.computeSecret(asPublic);
    const info = Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]);
    const ikm = Buffer.from(hkdfSync('sha256', shared, auth, info, 32));
    const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
    const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
    const d = createDecipheriv('aes-128-gcm', cek, nonce);
    d.setAuthTag(cipherText.subarray(cipherText.length - 16));
    const plain = Buffer.concat([d.update(cipherText.subarray(0, cipherText.length - 16)), d.final()]);
    assert.equal(plain[plain.length - 1], 2, '最後のレコードの印');
    return plain.subarray(0, plain.length - 1).toString('utf8');
  };
  return { subscription, decrypt };
}

const m: Mention = {
  id: 'gmail:1',
  platform: 'gmail',
  author: 'taro@example.com',
  authorName: '山田 太郎',
  text: '来週の打ち合わせどうですか',
  createdAt: '2026-11-18T00:00:00Z',
  replyRef: {},
};

test('プッシュ: RFC 8291 の例（Appendix A）と同じ暗号文になる', () => {
  const body = encryptPayload(
    Buffer.from('When I grow up, I want to be a watermelon'),
    {
      endpoint: 'https://push.example.net/push/JzLQ3raZJfFBR0aqvOMsLrt54w4rJUsV',
      keys: {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
    },
    {
      salt: Buffer.from('DGv6ra1nlYgDCS1FRnbzlw', 'base64url'),
      localPrivateKey: Buffer.from('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw', 'base64url'),
    },
  );
  assert.equal(
    body.toString('base64url'),
    'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
  );
});

test('プッシュ: 暗号化した中身を、届け先の鍵で元に戻せる', () => {
  const browser = fakeBrowser();
  const body = encryptPayload(Buffer.from('こんにちは'), browser.subscription);
  assert.equal(browser.decrypt(body), 'こんにちは');
});

test('プッシュ: VAPID の署名は公開鍵で検証でき、宛先はプッシュサービスになる', () => {
  const keys = generateVapidKeys();
  const header = vapidAuthorization('https://push.example/send/abc', keys, 'https://yorisoi.example');
  const [, jwt, k] = header.match(/^vapid t=([^,]+), k=(.+)$/)!;
  assert.equal(k, keys.publicKey);
  const [h, c, sig] = jwt.split('.');
  const claims = JSON.parse(Buffer.from(c, 'base64url').toString());
  assert.equal(claims.aud, 'https://push.example');
  assert.equal(claims.sub, 'https://yorisoi.example');
  assert.ok(claims.exp > Date.now() / 1000 && claims.exp <= Date.now() / 1000 + 24 * 3600);
  const pub = Buffer.from(keys.publicKey, 'base64url');
  const key = createPublicKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', x: pub.subarray(1, 33).toString('base64url'), y: pub.subarray(33).toString('base64url') },
  });
  assert.ok(verify('sha256', Buffer.from(`${h}.${c}`), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
});

test('プッシュ通知: 登録した端末に新着を送り、鍵と届け先はファイルに残る', async () => {
  const path = await tempFile('push.json');
  const browser = fakeBrowser();
  const { fetch, calls } = fakeFetch({ 'push.example': {} });
  const push = new PushNotifier({ path }, fetch);
  await push.load();
  await push.subscribe(browser.subscription, 'https://yorisoi.example/inbox');
  await push.subscribe(browser.subscription, 'https://yorisoi.example'); // 同じ端末は1件にまとまる
  assert.equal(push.count, 1);

  await push.notify([m]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, browser.subscription.endpoint);
  assert.equal(calls[0].headers['Content-Encoding'], 'aes128gcm');
  assert.match(calls[0].headers.Authorization, /^vapid t=/);
  const sent = JSON.parse(browser.decrypt(Buffer.from(calls[0].body as unknown as Uint8Array)));
  assert.deepEqual(sent, pushPayload([m]));
  assert.match(sent.body, /山田 太郎/);

  // 再起動しても同じ鍵・同じ届け先を使う
  const again = new PushNotifier({ path }, fetch);
  await again.load();
  assert.equal(again.publicKey, push.publicKey);
  assert.equal(again.count, 1);
  assert.equal(JSON.parse(await readFile(path, 'utf8')).subscriptions[0].origin, 'https://yorisoi.example');
});

test('プッシュ通知: 無効になった届け先（410/404）は自動で片づける', async () => {
  const { fetch } = fakeFetch({}); // どこにも一致しない → 404
  const push = new PushNotifier({ path: await tempFile('push.json') }, fetch);
  await push.load();
  await push.subscribe(fakeBrowser().subscription);
  await push.notify([m]);
  assert.equal(push.count, 0);
});

test('プッシュ通知: 1台も届かないエラーは失敗として伝える', async () => {
  const failing = (async () => new Response('busy', { status: 500 })) as typeof fetch;
  const push = new PushNotifier({ path: await tempFile('push.json') }, failing);
  await push.load();
  await push.subscribe(fakeBrowser().subscription);
  await assert.rejects(push.notify([m]), /HTTP 500/);
  assert.equal(push.count, 1);
});

test('プッシュ通知: 不正な登録内容は受け付けない', async () => {
  const push = new PushNotifier({ path: await tempFile('push.json') });
  await push.load();
  const good = fakeBrowser().subscription;
  await assert.rejects(push.subscribe({ ...good, endpoint: 'http://push.example/x' }), /不正/);
  await assert.rejects(push.subscribe({ endpoint: good.endpoint, keys: { p256dh: 'AAAA', auth: good.keys.auth } }), /不正/);
  await assert.rejects(push.subscribe(null), /不正/);
});
