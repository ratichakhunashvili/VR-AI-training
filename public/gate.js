// Sign-in screen. On a host that serves pages as plain static files (Vercel) the browser's own password prompt can't appear,
// so the page asks for the site password itself and the server sets a cookie. The password never sits in this file.
(async () => {
  let st;
  try { st = await (await fetch('/api/auth', { cache: 'no-store' })).json(); } catch { return; } // no API (plain static host): nothing to gate
  if (!st || !st.required || st.authed) return;

  const wrap = document.createElement('div');
  wrap.id = 'gate';
  wrap.setAttribute('role', 'dialog'); wrap.setAttribute('aria-modal', 'true'); wrap.setAttribute('aria-label', 'Sign in');
  wrap.style.cssText = 'position:fixed;inset:0;z-index:99999;display:grid;place-items:center;background:rgba(244,246,240,.96);font-family:system-ui,sans-serif;color:#1a1c16';
  const box = document.createElement('form');
  box.style.cssText = 'width:min(360px,90vw);padding:24px;background:#fff;border:1px solid #c0c7d3;border-radius:20px;display:grid;gap:12px;box-shadow:0 8px 30px rgba(0,0,0,.08)';
  const h = document.createElement('h2'); h.textContent = 'Practice Room'; h.style.cssText = 'margin:0;font-size:20px';
  const p = document.createElement('p'); p.style.cssText = 'margin:0;font-size:14px;line-height:20px;color:#444';
  box.append(h, p);
  if (st.misconfigured) {
    p.textContent = 'This site is locked. The owner has not set a password yet (APP_PASSWORD in the hosting settings).';
  } else {
    p.textContent = 'Enter the password to continue.';
    const input = document.createElement('input');
    input.type = 'password'; input.id = 'gatePassword'; input.autocomplete = 'current-password'; input.required = true; input.setAttribute('aria-label', 'Password');
    input.style.cssText = 'font:inherit;padding:10px 12px;border:1px solid #c0c7d3;border-radius:12px';
    const btn = document.createElement('button'); btn.type = 'submit'; btn.textContent = 'Continue'; btn.id = 'gateSubmit';
    btn.style.cssText = 'font:inherit;font-weight:600;padding:10px 14px;border:0;border-radius:9999px;background:#2f6b3b;color:#fff;cursor:pointer';
    const err = document.createElement('div'); err.id = 'gateError'; err.setAttribute('role', 'alert'); err.style.cssText = 'min-height:18px;font-size:13px;color:#b3261e';
    box.append(input, btn, err);
    box.addEventListener('submit', async (e) => {
      e.preventDefault(); btn.disabled = true; err.textContent = '';
      try {
        const r = await fetch('/api/auth', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: input.value }) });
        const j = await r.json().catch(() => ({}));
        if (r.ok && j.ok) { location.reload(); return; } // reload so the page loads its settings again, now signed in
        err.textContent = j.message || 'Could not sign in.'; input.select();
      } catch { err.textContent = 'Could not reach the server.'; }
      btn.disabled = false;
    });
    queueMicrotask(() => input.focus());
  }
  wrap.append(box);
  (document.body || document.documentElement).append(wrap);
})();
