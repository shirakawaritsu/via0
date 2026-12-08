/* via0 zero-FOUC device/view boot & legacy SW cache healer (strict CSP script-src 'self') */
(() => {
  const root = document.documentElement;
  const h = window.location.hash;
  const isTouchPhone = Boolean(
    window.matchMedia && window.matchMedia('(pointer: coarse) and (max-width: 640px), (pointer: coarse) and (max-height: 520px) and (max-width: 960px)').matches
  );
  const explicitSite = h === '#about' || h === '#tool' || h === '#principle' || h === '#oss' || h === '#faq' || h === '#notes';
  const explicitRx = h === '#r' || h === '#receive';
  root.dataset.view = (explicitRx || (isTouchPhone && !explicitSite)) ? 'receive' : 'site';

  // Automatically purge legacy SW caches (v1..v13) so returning browsers immediately sync HTML/CSS/JS
  if ('caches' in window && navigator.onLine !== false) {
    caches.keys().then(keys => {
      const legacy = keys.filter(k => k.startsWith('via0-static-') && k !== 'via0-static-v33');
      if (!legacy.length) return;
      Promise.all(legacy.map(k => caches.delete(k)))
        .then(() => navigator.serviceWorker?.getRegistrations?.() || [])
        .then(regs => Promise.all(regs.map(r => r.update().catch(() => {}))))
        .then(() => {
          try {
            if (sessionStorage.getItem('via0-healed-v33') !== '1') {
              sessionStorage.setItem('via0-healed-v33', '1');
              window.location.reload();
            }
          } catch {}
        })
        .catch(() => {});
    }).catch(() => {});
  }
})();
