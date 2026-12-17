/* Web push helper (phone notification panel + computer notifications). Used by hostel.html and the student portal.
   TEC_PUSH.state(swUrl) -> 'unsupported' | 'denied' | 'off' | 'on'
   TEC_PUSH.enable(api, swUrl) / disable(api, swUrl) / sync(api, swUrl) / badge(n) */
window.TEC_PUSH = (function () {
  const supported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  const key64 = s => { const raw = atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(raw, c => c.charCodeAt(0)); };
  const reg = swUrl => navigator.serviceWorker.register(swUrl).then(() => navigator.serviceWorker.ready);
  async function state(swUrl) {
    if (!supported()) return 'unsupported';
    if (Notification.permission === 'denied') return 'denied';
    const sub = await (await reg(swUrl)).pushManager.getSubscription();
    return sub && Notification.permission === 'granted' ? 'on' : 'off';
  }
  async function enable(api, swUrl) {
    if (!supported()) return { ok: false, message: 'This browser does not support notifications.' };
    if ((await Notification.requestPermission()) !== 'granted') return { ok: false, message: 'Notifications are blocked. Allow them in the browser / phone settings for this site.' };
    const k = await api({ action: 'getPushKey' });
    if (!k || !k.publicKey) return { ok: false, message: 'Push is not set up on the server yet (VAPID keys missing).' };
    const r = await reg(swUrl);
    let sub = await r.pushManager.getSubscription();
    if (!sub) sub = await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key64(k.publicKey) });
    return api({ action: 'pushSubscribe', subscription: sub.toJSON() });
  }
  async function disable(api, swUrl) {
    const sub = await (await reg(swUrl)).pushManager.getSubscription();
    if (sub) { await api({ action: 'pushUnsubscribe', endpoint: sub.endpoint }); await sub.unsubscribe(); }
  }
  /* Re-attach this device to whoever is logged in now (safe to call on every page load). */
  async function sync(api, swUrl) {
    try { if (supported() && Notification.permission === 'granted') { const sub = await (await reg(swUrl)).pushManager.getSubscription(); if (sub) await api({ action: 'pushSubscribe', subscription: sub.toJSON() }); } } catch (_) {}
  }
  function badge(n) { try { if (navigator.setAppBadge) (n > 0 ? navigator.setAppBadge(n) : navigator.clearAppBadge()); } catch (_) {} }
  function beep() { try { const c = new (window.AudioContext || window.webkitAudioContext)(), o = c.createOscillator(), g = c.createGain(); o.connect(g); g.connect(c.destination); o.frequency.value = 880; g.gain.setValueAtTime(.2, c.currentTime); g.gain.exponentialRampToValueAtTime(.001, c.currentTime + .5); o.start(); o.stop(c.currentTime + .5); } catch (_) {} }
  return { supported, state, enable, disable, sync, badge, beep };
})();
