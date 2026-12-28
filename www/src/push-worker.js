const valid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const windows = async () =>
  (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((client) => {
    const url = new URL(client.url);
    return url.origin === self.location.origin && ['/app', '/app/'].includes(url.pathname);
  });
async function notify(data) {
  const reference =
    typeof data?.reference === 'string' && valid.test(data.reference) ? data.reference : null;
  await self.registration.showNotification('HerSpace', {
    body: 'You have an update in HerSpace.',
    icon: '/icon-192.png',
    tag: reference ?? 'herspace-update',
    data: { reference },
  });
  for (const client of await windows()) client.postMessage({ event: 'observed', reference });
}
self.addEventListener('push', (event) => {
  let data;
  try {
    data = event.data?.json();
  } catch {
    data = null;
  }
  event.waitUntil(notify(data));
});
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const ref = event.notification.data?.reference;
  const reference = typeof ref === 'string' && valid.test(ref) ? ref : null;
  event.waitUntil(
    (async () => {
      const [client] = await windows();
      if (client) {
        await client.focus();
        client.postMessage({ event: 'opened', reference });
      } else await self.clients.openWindow(reference ? '/app#update=' + reference : '/app');
    })(),
  );
});
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(
    windows().then((tabs) => tabs.forEach((client) => client.postMessage({ event: 'changed' }))),
  );
});
