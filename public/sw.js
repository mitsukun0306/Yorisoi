// ホーム画面に追加できるようにするためのサービスワーカー。
// 受信箱はいつも最新を見たいので、キャッシュはせずそのままネットワークに流す。
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
// アプリを閉じていても、サーバーからの知らせ（プッシュ）を受け取って通知を出す
self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch { /* 中身が読めなくても通知は出す */ }
  e.waitUntil(
    self.registration.showNotification(data.title || 'Yorisoi に新着があります', {
      body: data.body || '',
      tag: 'yorisoi-new',
      renotify: true,
      icon: 'icon-192.png',
      badge: 'icon-192.png',
    }),
  );
});
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(
    self.clients.matchAll({ type: 'window' }).then((list) => (list[0] ? list[0].focus() : self.clients.openWindow('./'))),
  );
});
