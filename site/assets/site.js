(() => {
  const root = document.documentElement;
  const themeBtn = document.getElementById('theme-btn');

  const isDarkNow = () => {
    if (root.dataset.theme === 'dark') return true;
    if (root.dataset.theme === 'light') return false;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  };

  if (themeBtn) {
    themeBtn.addEventListener('click', () => {
      const next = isDarkNow() ? 'light' : 'dark';
      root.dataset.theme = next;
      try {
        localStorage.setItem('traceoff-theme', next);
      } catch {
        // Ignore storage errors in private browsing.
      }
    });
  }

  const tabs = Array.from(document.querySelectorAll('[data-shot-tab]'));
  const panels = Array.from(document.querySelectorAll('[data-shot-panel]'));
  if (tabs.length === 0 || panels.length === 0) return;

  const selectShot = (name) => {
    tabs.forEach((tab) => {
      const active = tab.getAttribute('data-shot-tab') === name;
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    panels.forEach((panel) => {
      const active = panel.getAttribute('data-shot-panel') === name;
      panel.hidden = !active;
    });
  };

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.getAttribute('data-shot-tab');
      if (target) selectShot(target);
    });
  });

  if ('serviceWorker' in navigator && typeof navigator.serviceWorker.getRegistrations === 'function') {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => {
        regs.forEach((reg) => {
          try {
            if (new URL(reg.scope).pathname === '/traceoff/') {
              reg.unregister();
            }
          } catch {
            // Ignore malformed scope URLs.
          }
        });
      })
      .catch(() => {
        // Ignore service worker lookup errors.
      });
  }
})();
