/* Staff session + API client for the attendance dashboard (own login, own storage key). */
window.ATT = (function () {
  const KEY = 'tecAttendanceSession';
  const load = () => { try { const s = JSON.parse(localStorage.getItem(KEY) || 'null'); return s && s.token && s.exp > Date.now() ? s : null; } catch (_) { return null; } };
  const save = s => localStorage.setItem(KEY, JSON.stringify(s));
  const clear = () => localStorage.removeItem(KEY);
  async function api(payload) {
    const body = Object.assign({}, payload); const s = load(); if (s && !body.token) body.token = s.token;
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 30000);
    try {
      const res = await fetch(window.TEC_API_URL, { method: 'POST', signal: ctl.signal, body: JSON.stringify(body),
        headers: Object.assign({ 'Content-Type': 'application/json', apikey: window.TEC_SUPABASE_ANON_KEY }, window.TEC_FUNCTION_REGION ? { 'x-region': window.TEC_FUNCTION_REGION } : {}) });
      const r = await res.json().catch(() => ({ ok: false, message: 'Server error (HTTP ' + res.status + ').' }));
      if (r.code === 'AUTH' && load()) { clear(); location.reload(); }
      return res.ok ? r : Object.assign({}, r, { ok: false });
    } catch (e) { return { ok: false, message: e.name === 'AbortError' ? 'Request timed out. Check your connection.' : 'Network error. Check your connection.' }; }
    finally { clearTimeout(t); }
  }
  return { api, load, save, clear };
})();
