import {
  createCipheriv,
  createECDH,
  createPrivateKey,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import type { FetchFn } from '../adapters/http.ts';

/**
 * Web Push（アプリを閉じていてもスマホに届く通知）を送るための最小実装。
 * 外部ライブラリは使わず、標準の暗号機能だけで書いている。
 * - 中身の暗号化: RFC 8291（aes128gcm）
 * - 送り主の証明（VAPID）: RFC 8292
 */

/** ブラウザが発行する「この端末への届け先」。 */
export interface PushSubscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
}

/** サーバーの身元を示す鍵（VAPID）。公開鍵はブラウザに渡し、秘密鍵はサーバーだけが持つ。 */
export interface VapidKeys {
  /** 圧縮なしのP-256公開鍵（65バイト）を base64url にしたもの */
  publicKey: string;
  /** P-256秘密鍵（32バイト）を base64url にしたもの */
  privateKey: string;
}

const b64u = (b: Uint8Array): string => Buffer.from(b).toString('base64url');
const fromB64u = (s: string): Buffer => Buffer.from(s, 'base64url');

export function generateVapidKeys(): VapidKeys {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const pub = Buffer.concat([Buffer.from([4]), fromB64u(jwk.x!), fromB64u(jwk.y!)]);
  return { publicKey: b64u(pub), privateKey: privateKey.export({ format: 'jwk' }).d! };
}

function vapidPrivateKey(keys: VapidKeys): KeyObject {
  const pub = fromB64u(keys.publicKey);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error('VAPID公開鍵の形式が不正です');
  return createPrivateKey({
    format: 'jwk',
    key: { kty: 'EC', crv: 'P-256', x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)), d: keys.privateKey },
  });
}

/** プッシュサービスに「このサーバーからの送信です」と示すヘッダーを作る。 */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(
    Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })),
  );
  const unsigned = `${header}.${claims}`;
  const signature = sign('sha256', Buffer.from(unsigned), { key: vapidPrivateKey(keys), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${b64u(signature)}, k=${keys.publicKey}`;
}

/**
 * 通知の中身を、届け先の端末だけが読めるように暗号化する（RFC 8291）。
 * salt と localKey はテスト用。ふだんは毎回ランダムに作る。
 */
export function encryptPayload(
  payload: Uint8Array,
  subscription: PushSubscription,
  opts: { salt?: Buffer; localPrivateKey?: Buffer } = {},
): Buffer {
  const uaPublic = fromB64u(subscription.keys.p256dh);
  const authSecret = fromB64u(subscription.keys.auth);
  if (uaPublic.length !== 65 || authSecret.length !== 16) throw new Error('通知の届け先の鍵が不正です');
  // 1通で送れる大きさ（4096バイト）に収める
  if (payload.length > 3900) throw new Error('通知の中身が大きすぎます');

  const ecdh = createECDH('prime256v1');
  if (opts.localPrivateKey) ecdh.setPrivateKey(opts.localPrivateKey);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const salt = opts.salt ?? randomBytes(16);

  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));

  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  // 末尾の 0x02 は「これが最後のレコード」の印
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);

  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(4096, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

export interface SendResult {
  ok: boolean;
  status: number;
  /** 届け先がもう無効（アプリを消した、通知を切った等）。登録を消してよい */
  gone: boolean;
}

/** 1つの届け先に通知を送る。 */
export async function sendPush(
  subscription: PushSubscription,
  payload: string,
  opts: { vapid: VapidKeys; subject: string; fetch?: FetchFn; ttlSeconds?: number },
): Promise<SendResult> {
  const res = await (opts.fetch ?? fetch)(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: vapidAuthorization(subscription.endpoint, opts.vapid, opts.subject),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(opts.ttlSeconds ?? 24 * 3600),
      Urgency: 'high',
    },
    body: new Uint8Array(encryptPayload(Buffer.from(payload, 'utf8'), subscription)),
    signal: AbortSignal.timeout(15_000),
  });
  return { ok: res.ok, status: res.status, gone: res.status === 404 || res.status === 410 };
}
