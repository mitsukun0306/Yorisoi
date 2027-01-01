// Yorisoi アプリの画面。外部ライブラリは使わない。
import { initMoney } from './money.js';

const LABEL = { instagram: 'Instagram', gmail: 'Gmail', slack: 'Slack', mock: 'テスト' };
const STATUS = { new: '未返信', notified: '未返信', replied: '返信済み', ignored: '対応不要' };

const $ = (id) => document.getElementById(id);
const state = { view: 'open', platform: null, mentions: [], platforms: [], push: false, pushOn: false };

const storage = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* 保存できなくても動く */ } },
};

async function api(path, options = {}) {
  const token = storage.get('yorisoi-token');
  const res = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (res.status === 401) {
    showGate();
    throw new Error(body.error || '合言葉が必要です');
  }
  if (!res.ok) throw new Error(body.error || `エラー (${res.status})`);
  return body;
}

function showGate() {
  $('token-gate').hidden = false;
  document.querySelectorAll('main > section[data-screen]').forEach((el) => (el.hidden = true));
  $('bottom-nav').hidden = true;
}

function toast(message, isError = false) {
  const el = $('toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toast.timer);
  // 長い文は読み終わるまで出しておく（最長20秒）。押せばすぐ消える
  const ms = Math.min(20000, Math.max(isError ? 6000 : 3000, String(message).length * 120));
  toast.timer = setTimeout(() => (el.hidden = true), ms);
  el.onclick = () => { clearTimeout(toast.timer); el.hidden = true; };
}

const timeFmt = new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' });
function relativeTime(iso) {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return 'たった今';
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  return timeFmt.format(new Date(iso));
}

function renderFilters() {
  const box = $('filters');
  box.replaceChildren();
  const platforms = [...new Set([...state.platforms, ...state.mentions.map((m) => m.platform)])];
  if (platforms.length < 2) return;
  for (const p of [null, ...platforms]) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = p ? LABEL[p] ?? p : 'すべてのサービス';
    b.setAttribute('aria-pressed', String(state.platform === p));
    b.onclick = () => { state.platform = p; bulk.armed = false; render(); };
    box.append(b);
  }
}

function renderItem(m) {
  const li = $('item-tpl').content.firstElementChild.cloneNode(true);
  const badge = li.querySelector('.badge');
  badge.textContent = LABEL[m.platform] ?? m.platform;
  badge.dataset.platform = m.platform;
  li.querySelector('.author').textContent = m.authorName ? `${m.authorName}` : m.author;
  li.querySelector('.author').title = m.author;
  const time = li.querySelector('.time');
  time.textContent = relativeTime(m.createdAt);
  time.dateTime = m.createdAt;
  time.title = new Date(m.createdAt).toLocaleString('ja-JP');
  li.querySelector('.text').textContent = m.text;

  if (m.accountLabel) {
    // 複数のアカウントをつないでいるときは、どのアカウントに届いたものかを出す
    const acc = li.querySelector('.account');
    acc.textContent = `宛先: ${m.accountLabel}`;
    acc.hidden = false;
  }
  const st = li.querySelector('.state');
  st.textContent = STATUS[m.status] ?? m.status;
  st.dataset.status = m.status;
  const link = li.querySelector('.open-link');
  if (m.url && /^https:\/\//.test(m.url)) link.href = m.url; else link.remove();

  const open = m.status === 'new' || m.status === 'notified';
  const form = li.querySelector('.reply');
  if (m.reply) {
    const sent = li.querySelector('.sent-reply');
    sent.textContent = `${m.reply.by === 'rule' ? '自動返信' : 'あなたの返信'}：${m.reply.text}`;
    sent.hidden = false;
  }
  if (!open) {
    form.remove();
    if (m.status === 'ignored') {
      const reopen = li.querySelector('.reopen');
      reopen.hidden = false;
      reopen.onclick = () => act(m, 'reopen');
    }
    return li;
  }

  if (m.canReply === false) {
    // Yorisoi から返信できないもの（Slackの通知メールなど）は、元のサービスへのリンクを出す
    form.remove();
    const ext = li.querySelector('.external');
    ext.hidden = false;
    const name = LABEL[m.platform] ?? m.platform;
    ext.querySelector('.external-note').textContent = `${name}の通知メールから取り込んだため、返信は${name}で行います。`;
    const openBtn = ext.querySelector('.open-external');
    if (m.url && /^https:\/\//.test(m.url)) {
      openBtn.href = m.url;
      openBtn.textContent = `${name}で開く ↗`;
      li.querySelector('.open-link')?.remove();
    } else openBtn.remove();
    ext.querySelector('.ignore').onclick = () => act(m, 'ignore').catch((err) => toast(err.message, true));
    ext.querySelector('.done').onclick = () => act(m, 'done').catch((err) => toast(err.message, true));
    return li;
  }

  const textarea = form.querySelector('textarea');
  const sendBtn = form.querySelector('.send');
  const draftKey = `yorisoi-draft:${m.id}`;
  textarea.value = storage.get(draftKey) ?? '';
  textarea.oninput = () => storage.set(draftKey, textarea.value);
  textarea.onkeydown = (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) form.requestSubmit();
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = textarea.value.trim();
    if (!text) return textarea.focus();
    sendBtn.disabled = true;
    sendBtn.textContent = '送信中…';
    try {
      await act(m, 'reply', { text });
      storage.set(draftKey, '');
      toast(`${m.authorName || m.author} に返信しました`);
    } catch (err) {
      toast(err.message, true);
      sendBtn.disabled = false;
      sendBtn.textContent = '返信する';
    }
  };
  form.querySelector('.ignore').onclick = () => act(m, 'ignore').catch((err) => toast(err.message, true));
  return li;
}

async function act(m, action, body) {
  const { mention } = await api(`/api/mentions/${encodeURIComponent(m.id)}/${action}`, {
    method: 'POST',
    body: JSON.stringify(body ?? {}),
  });
  // 対応不要にすると、上限を超えた古い「対応不要」がサーバー側で削除されるので、一覧を取り直す
  if (action === 'ignore' || !mention) return load();
  state.mentions = state.mentions.map((x) => (x.id === mention.id ? mention : x));
  render();
}

function render() {
  const isOpen = (m) => m.status === 'new' || m.status === 'notified';
  const openCount = state.mentions.filter(isOpen).length;
  $('open-count').textContent = openCount ? String(openCount) : '';
  document.title = openCount ? `(${openCount}) Yorisoi` : 'Yorisoi';
  if ('setAppBadge' in navigator) (openCount ? navigator.setAppBadge(openCount) : navigator.clearAppBadge()).catch(() => {});

  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.view === state.view)));
  renderFilters();

  const items = state.mentions
    .filter((m) => state.view === 'all' || isOpen(m))
    .filter((m) => !state.platform || m.platform === state.platform);
  $('list').replaceChildren(...items.map(renderItem));
  renderBulk(items.filter(isOpen));
  $('empty').hidden = items.length > 0;
  $('empty').querySelector('.empty-title').textContent =
    state.view === 'all' ? 'まだメッセージはありません' : '未返信のメッセージはありません';
}

// 「表示中をすべて対応不要」。押し間違いを防ぐため、2回押して初めて実行する
const bulk = { armed: false, timer: null };
function renderBulk(openItems) {
  const btn = $('bulk-ignore');
  $('bulk').hidden = state.view !== 'open' || openItems.length < 2;
  const scope = state.platform ? `${LABEL[state.platform] ?? state.platform}の` : '表示中の';
  btn.textContent = bulk.armed
    ? `${openItems.length} 件を対応不要にします。もう一度押すと実行`
    : `${scope} ${openItems.length} 件をすべて対応不要にする`;
  btn.classList.toggle('danger', bulk.armed);
  btn.onclick = async () => {
    clearTimeout(bulk.timer);
    if (!bulk.armed) {
      bulk.armed = true;
      bulk.timer = setTimeout(() => { bulk.armed = false; render(); }, 5000);
      return render();
    }
    bulk.armed = false;
    btn.disabled = true;
    try {
      const { count } = await api('/api/mentions/bulk-ignore', { method: 'POST', body: JSON.stringify({ ids: openItems.map((m) => m.id) }) });
      await load();
      toast(`${count} 件を対応不要にしました（直近50件は「すべて」から元に戻せます）`);
    } catch (err) {
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };
}

async function load() {
  const [{ mentions }, status] = await Promise.all([api('/api/mentions?status=all'), api('/api/status')]);
  state.mentions = mentions;
  state.platforms = status.platforms;
  state.push = Boolean(status.push);
  state.moneyImport = Boolean(status.moneyImport);
  setupScreens(Boolean(status.money));
  const notice = $('notice');
  notice.hidden = status.platforms.length > 0;
  notice.textContent = 'まだサービスがつながっていません。.env にキーを設定すると、ここにメッセージが集まります。';
  render();
}

async function sync() {
  const btn = $('sync-btn');
  btn.disabled = true;
  btn.classList.add('syncing');
  try {
    const r = await api('/api/sync', { method: 'POST' });
    await load();
    if (r.errors.length) toast(`一部のサービスで確認できませんでした: ${r.errors.map((e) => e.platform).join('、')}`, true);
    else toast(r.added ? `${r.added} 件の新着があります` : '新着はありません');
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.classList.remove('syncing');
  }
}

function listenForNew() {
  const token = storage.get('yorisoi-token');
  const es = new EventSource(`/api/events${token ? `?token=${encodeURIComponent(token)}` : ''}`);
  es.addEventListener('mentions', (e) => {
    const mentions = JSON.parse(e.data);
    load().catch(() => {});
    toast(`${mentions.length} 件の新着があります`);
    // プッシュ通知が有効なら通知はサーバーから届くので、ここでは出さない（二重になるため）
    if (!state.pushOn && 'Notification' in window && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
      const first = mentions[0];
      const body = mentions.length === 1
        ? `${first.authorName || first.author}: ${first.text.slice(0, 80)}`
        : `${LABEL[first.platform] ?? first.platform} ほか、${mentions.length} 件`;
      navigator.serviceWorker?.ready
        .then((reg) => reg.showNotification('Yorisoi に新着があります', { body, tag: 'yorisoi-new', icon: 'icon-192.png' }))
        .catch(() => new Notification('Yorisoi に新着があります', { body }));
    }
  });
}

const keyBytes = (b64u) => Uint8Array.from(atob(b64u.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// アプリを閉じていても届く通知（プッシュ）に、この端末を登録する。使えない環境では false を返す
async function enablePush() {
  if (!state.push || !('serviceWorker' in navigator) || !('PushManager' in window)) return false;
  const reg = await navigator.serviceWorker.ready;
  const { publicKey } = await api('/api/push/key');
  const key = keyBytes(publicKey);
  let sub = await reg.pushManager.getSubscription();
  const current = sub?.options.applicationServerKey;
  // サーバーの鍵が変わっていたら（置き場所を移した等）登録し直す
  if (sub && current && !sameBytes(new Uint8Array(current), key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON(), origin: location.origin }) });
  state.pushOn = true;
  return true;
}

function setupNotifications() {
  const btn = $('notify-btn');
  if (!('Notification' in window)) {
    // iPhone は、ホーム画面に追加したアプリの中でしか通知を使えない
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
    const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (ios && !installed) {
      $('install-hint').textContent = '通知を受け取るには、共有ボタンから「ホーム画面に追加」を選び、追加された Yorisoi のアイコンから開いてください。';
      $('install-hint').hidden = false;
    }
    return;
  }
  if (Notification.permission === 'granted') {
    // 許可済みなら、開くたびに登録を確かめ直す（サーバー側の登録が消えていても元に戻る）
    enablePush().catch(() => {});
    return;
  }
  if (Notification.permission !== 'default') return;
  btn.hidden = false;
  btn.onclick = async () => {
    const result = await Notification.requestPermission();
    btn.hidden = true;
    if (result !== 'granted') return toast('通知はオフのままです');
    try {
      if (await enablePush()) {
        await api('/api/push/test', { method: 'POST', body: '{}' });
        toast('通知をオンにしました。テストの通知を送りました');
      } else {
        toast('新着を通知でお知らせします（この端末では、アプリを開いている間だけ届きます）');
      }
    } catch (err) {
      toast(`通知を設定できませんでした: ${err.message}`, true);
    }
  };
}

// 機能ごとのタブ（下のナビ）。機能を足すときは、index.html に <section data-screen="名前"> とナビのボタンを足し、
// ここに「開いたときにすること」を登録する。どのタブを開いていたかは端末に覚えておく
const money = initMoney({ api, toast });
const SCREENS = {
  inbox: {},
  money: { onShow: () => money.show(state.moneyImport) },
};
function showScreen(name) {
  if (!SCREENS[name] || SCREENS[name].disabled) name = 'inbox';
  storage.set('yorisoi-screen', name);
  document.querySelectorAll('main > section[data-screen]').forEach((el) => (el.hidden = el.dataset.screen !== name));
  $('sync-btn').hidden = name !== 'inbox';
  document.querySelectorAll('#bottom-nav button').forEach((b) => {
    if (b.dataset.screen === name) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  window.scrollTo(0, 0);
  SCREENS[name].onShow?.()?.catch((err) => toast(err.message, true));
}
function setupScreens(hasMoney) {
  if (setupScreens.done) return;
  setupScreens.done = true;
  SCREENS.money.disabled = !hasMoney;
  const buttons = [...document.querySelectorAll('#bottom-nav button')];
  for (const b of buttons) {
    b.hidden = Boolean(SCREENS[b.dataset.screen]?.disabled);
    b.onclick = () => showScreen(b.dataset.screen);
  }
  // タブが1つしか無いときはナビを出さない
  if (buttons.filter((b) => !b.hidden).length < 2) return;
  $('bottom-nav').hidden = false;
  document.body.classList.add('has-nav');
  showScreen(storage.get('yorisoi-screen') || 'inbox');
}

document.querySelectorAll('.tabs button').forEach((b) => (b.onclick = () => { state.view = b.dataset.view; bulk.armed = false; render(); }));
$('sync-btn').onclick = sync;
$('token-form').onsubmit = (e) => {
  e.preventDefault();
  storage.set('yorisoi-token', $('token-input').value);
  location.reload();
};
setInterval(render, 60_000); // 「○分前」を更新

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
load()
  .then(() => { setupNotifications(); listenForNew(); })
  .catch((err) => { if (!$('token-gate').hidden) return; toast(err.message, true); });
