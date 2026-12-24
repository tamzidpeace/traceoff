// Self-unregistering service worker to clear the legacy PWA previously hosted at /traceoff/.
// Leaves /traceoff/app/ and all other sites on the origin untouched.
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      if (typeof caches !== 'undefined') {
        const keys = await caches.keys();
        await Promise.all(
          keys
            .filter((key) => key.includes('/traceoff/') && !key.includes('/traceoff/app/'))
            .map((key) => caches.delete(key))
        );
      }

      const windowClients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      await self.registration.unregister();

      await Promise.all(
        windowClients.map((client) => {
          try {
            const url = new URL(client.url);
            if (url.pathname.startsWith('/traceoff/') && !url.pathname.startsWith('/traceoff/app/')) {
              return client.navigate(client.url);
            }
          } catch {
            // Ignore malformed client URLs.
          }
          return undefined;
        })
      );
    })()
  );
});
