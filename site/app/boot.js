/* via0 zero-FOUC device/view boot & legacy SW cache healer (strict CSP script-src 'self') */
(() => {
  const root = document.documentElement;
  const h = window.location.hash;
  const explicitRx = h === '#r' || h === '#receive';
  root.dataset.view = explicitRx ? 'receive' : 'site';
  if (explicitRx && new URLSearchParams(window.location.search).get('view') === 'art') root.dataset.rx = 'art';

  // Automatically purge legacy SW caches (v1..v13) so returning browsers immediately sync HTML/CSS/JS
  if ('caches' in window && navigator.onLine !== false) {
    caches.keys().then(keys => {
      const legacy = keys.filter(k => k.startsWith('via0-static-') && k !== 'via0-static-v64');
      if (!legacy.length) return;
      Promise.all(legacy.map(k => caches.delete(k)))
        .then(() => navigator.serviceWorker?.getRegistrations?.() || [])
        .then(regs => Promise.all(regs.map(r => r.update().catch(() => {}))))
        .then(() => {
          try {
            if (sessionStorage.getItem('via0-healed-v64') !== '1') {
              sessionStorage.setItem('via0-healed-v64', '1');
              window.location.reload();
            }
          } catch {}
        })
        .catch(() => {});
    }).catch(() => {});
  }
})();
