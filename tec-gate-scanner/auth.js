/* Password login for every page (phone scanner, security desk, admin, reports, student master).
   Usage:  <script src="auth.js" data-role="staff"></script>   staff OR admin may open the page
           <script src="auth.js" data-role="admin"></script>   admin only
           <script src="auth.js" data-role="warden"></script>  warden (all / boys / girls hostel) OR admin
           <script src="auth.js" data-role="dash"></script>     staff dashboard: principal, HOD, class incharge, other authorities OR admin
           <script src="auth.js" data-role="hostel"></script>   hostel monitoring: warden, principal, other authorities OR admin
   Load it AFTER supabase-config.js and supabase-api.js. */
window.TEC_AUTH = (function () {
  const KEY = 'tecSession';
  const tag = document.currentScript;
  const need = ['admin', 'warden', 'hostel', 'library', 'dash'].includes(tag && tag.dataset.role) ? tag.dataset.role : 'staff';

  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (s && s.token && s.exp > Date.now()) return s;
    } catch (_) {}
    return null;
  }
  function save(s) { try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (_) {} }
  function clear() { try { localStorage.removeItem(KEY); } catch (_) {} }
  function allowed(s) {
    if (!s) return false;
    if (s.role === 'admin') return true;
    if (need === 'warden') return s.role === 'warden';
    if (need === 'dash') return ['principal', 'official'].includes(s.role);   // staff dashboard: principal, HOD, class incharge, other authorities
    if (need === 'library') return ['librarian', 'principal', 'official'].includes(s.role);   // library page (principal / others view only)
    if (need === 'hostel') return ['warden', 'principal', 'official'].includes(s.role);   // hostel monitoring page
    if (need === 'staff') return s.role === 'staff';
    return false;
  }
  const ROLE_OPTIONS = {
    staff: [['staff', 'Shared password - Staff'], ['admin', 'Shared password - Admin']],
    admin: [['admin', 'Shared password - Admin']],
    library: [['admin', 'Shared password - Admin']],
    dash: [['admin', 'Shared password - Admin']],
    hostel: [['warden', 'Shared password - Warden (all hostels)'], ['warden_boys', 'Shared password - Boys hostel warden'], ['warden_girls', 'Shared password - Girls hostel warden'], ['admin', 'Shared password - Admin']],
    warden: [['warden', 'Shared password - Warden (all hostels)'], ['warden_boys', 'Shared password - Boys hostel warden'], ['warden_girls', 'Shared password - Girls hostel warden'], ['admin', 'Shared password - Admin']]
  };

  const css = `
  #tecLogin{position:fixed;inset:0;z-index:99999;background:rgba(45,10,29,.92);display:flex;align-items:center;justify-content:center;padding:16px;font-family:'Nunito Sans',Arial,sans-serif}
  #tecLogin form{background:#fff;border-radius:16px;padding:22px 20px;width:100%;max-width:380px;box-shadow:0 20px 60px rgba(0,0,0,.4)}
  #tecLogin h2{margin:0 0 4px;color:#7d0040;font-size:22px} #tecLogin p{margin:0 0 14px;color:#7a6571;font-size:14px}
  #tecLogin label{display:block;font-weight:700;font-size:13px;margin:12px 0 4px;color:#2d0a1d}
  #tecLogin input,#tecLogin select{width:100%;box-sizing:border-box;padding:13px 12px;font-size:17px;border:1px solid #d9b9ca;border-radius:10px;background:#fff;color:#26121c}
  #tecLogin .pw{display:flex;gap:8px} #tecLogin .pw button{flex:0 0 auto;padding:0 14px;border:1px solid #d9b9ca;background:#fbf1f6;border-radius:10px;font-size:15px}
  #tecLogin .go{width:100%;margin-top:16px;padding:14px;border:0;border-radius:10px;background:#bb005c;color:#fff;font-weight:800;font-size:17px}
  #tecLogin .go:disabled{opacity:.6} #tecLogin .msg{margin-top:12px;font-size:14px;min-height:18px;color:#7a6571} #tecLogin .msg.err{color:#c0002f;font-weight:700}
  #tecBar{display:block;width:fit-content;margin:6px 8px 0 auto;background:#fff;border:1px solid #ecd5e1;border-radius:20px;padding:4px 6px 4px 12px;font:600 12px 'Nunito Sans',Arial,sans-serif;color:#7d0040;box-shadow:0 2px 10px rgba(125,0,64,.15)}
  #tecBar button{margin-left:6px;border:0;background:#7d0040;color:#fff;border-radius:14px;padding:5px 10px;font-size:12px}`;

  function showLogin(note) {
    if (document.getElementById('tecLogin')) { if (note) setMsg(note, true); return; }
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    const bar = document.getElementById('tecBar'); if (bar) bar.remove();
    const d = document.createElement('div'); d.id = 'tecLogin';
    d.innerHTML = '<form id="tecLoginForm" autocomplete="on">' +
      '<h2>🔐 Login</h2><p>Thangavelu Engineering College · Gate System</p>' +
      '<label for="tecRole">Login with</label><select id="tecRole"><option value="user">👤 My account (username)</option>' + ROLE_OPTIONS[need].map(o => '<option value="' + o[0] + '">' + o[1] + '</option>').join('') + '</select>' +
      '<div id="tecUserBox"><label for="tecUser">Username</label><input id="tecUser" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="e.g. murugan"></div>' +
      '<div id="tecNameBox"><label for="tecName">Your name</label><input id="tecName" type="text" autocomplete="name" placeholder="e.g. Murugan (security)"></div>' +
      '<label for="tecPass">Password</label><div class="pw"><input id="tecPass" type="password" autocomplete="current-password" placeholder="Enter password" required><button type="button" id="tecEye" aria-label="Show password">👁</button></div>' +
      '<button class="go" id="tecGo" type="submit">Login</button><div class="msg" id="tecMsg"></div></form>';
    document.body.appendChild(d);
    const role = document.getElementById('tecRole'), pass = document.getElementById('tecPass');
    const userBox = document.getElementById('tecUserBox'), nameBox = document.getElementById('tecNameBox'), userIn = document.getElementById('tecUser');
    const syncMode = () => { const u = role.value === 'user'; userBox.style.display = u ? '' : 'none'; nameBox.style.display = u ? 'none' : ''; try { localStorage.setItem('tecLoginMode', role.value); } catch (_) {} };
    try { const m = localStorage.getItem('tecLoginMode'); if (m && [...role.options].some(o => o.value === m)) role.value = m; userIn.value = localStorage.getItem('tecLastUser') || ''; document.getElementById('tecName').value = localStorage.getItem('tecLastName') || ''; } catch (_) {}
    role.onchange = syncMode; syncMode();
    document.getElementById('tecEye').onclick = () => { pass.type = pass.type === 'password' ? 'text' : 'password'; };
    document.getElementById('tecLoginForm').onsubmit = async ev => {
      ev.preventDefault();
      const go = document.getElementById('tecGo'); go.disabled = true; setMsg('Checking…');
      const body = role.value === 'user'
        ? { action: 'login', username: userIn.value.trim(), password: pass.value }
        : { action: 'login', role: role.value, name: document.getElementById('tecName').value.trim(), password: pass.value };
      const r = await window.TEC_SUPABASE_API(body);
      go.disabled = false;
      if (!r || !r.ok) { setMsg((r && r.message) || 'Login failed.', true); pass.select(); return; }
      try { localStorage.setItem('tecLastName', role.value === 'user' ? (localStorage.getItem('tecLastName') || '') : r.name); if (r.username) localStorage.setItem('tecLastUser', r.username); } catch (_) {}
      save({ token: r.token, role: r.role, scope: r.scope || 'ALL', name: r.name, username: r.username || '', exp: r.expiresAt });
      location.reload();
    };
    if (note) setMsg(note, true);
    setTimeout(() => (role.value === 'user' && !userIn.value ? userIn : pass).focus(), 50);
  }
  function setMsg(t, err) { const m = document.getElementById('tecMsg'); if (m) { m.textContent = t; m.className = 'msg' + (err ? ' err' : ''); } }

  function showBar(s) {
    if (document.getElementById('tecBar')) return;
    const b = document.createElement('div'); b.id = 'tecBar';
    b.innerHTML = '👤 ' + s.name.replace(/[<>&"]/g, '') + ' (' + s.role + (s.role === 'warden' && s.scope && s.scope !== 'ALL' ? ' - ' + s.scope.toLowerCase() : '') + ')<button type="button">Logout</button>';
    b.querySelector('button').onclick = () => { clear(); location.reload(); };
    const add = () => { const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st); document.body.insertBefore(b, document.body.firstChild); };
    document.body ? add() : document.addEventListener('DOMContentLoaded', add);
  }

  const api = {
    need,
    token: () => { const s = load(); return s ? s.token : ''; },
    session: load,
    role: () => { const s = load(); return s ? s.role : ''; },
    scope: () => { const s = load(); return s ? (s.scope || 'ALL') : 'ALL'; },
    ok: () => allowed(load()),
    expired: () => { const had = !!load(); clear(); showLogin(had ? 'Session expired. Please log in again.' : ''); },
    logout: () => { clear(); location.reload(); }
  };

  function boot() {
    const s = load();
    if (!allowed(s)) {
      showLogin(s ? 'This login cannot open this page. Please log in with the correct role.' : '');
      return;
    }
    showBar(s);
    /* Confirm the token is still accepted by the server (password changed / secret rotated). */
    window.TEC_SUPABASE_API({ action: 'whoami' }).then(r => { if (r && r.code === 'AUTH') api.expired(); });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
  return api;
})();
