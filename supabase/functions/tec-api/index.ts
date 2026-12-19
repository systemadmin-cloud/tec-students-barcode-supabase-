import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

/* ------------------------------------------------------------------ */
/*  Basics                                                             */
/* ------------------------------------------------------------------ */
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization,apikey,content-type,x-region',
  'Access-Control-Allow-Methods': 'POST,OPTIONS',
  /* Browser remembers the permission check for 2 hours, so a scan is ONE request instead of two. */
  'Access-Control-Max-Age': '7200',
};
const out = (x: unknown, status = 200) =>
  new Response(JSON.stringify(x), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

const nowISO = () => new Date().toISOString();
const TZ = 'Asia/Kolkata';
const fmtDate = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
const fmtTime = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
const istDate = (v: unknown) => (v ? fmtDate.format(new Date(v as string)) : '');
const istTime = (v: unknown) => (v ? fmtTime.format(new Date(v as string)) : '');
const indiaDay = () => fmtDate.format(new Date());
const withIST = (x: any) => ({ ...x, date: istDate(x.timestamp), time: istTime(x.timestamp) });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/* Run slow work (Google Sheets mirror) AFTER the response has been sent.
   EdgeRuntime.waitUntil keeps the worker alive until the promise settles. */
declare const EdgeRuntime: { waitUntil(p: Promise<unknown>): void } | undefined;
const background = (p: Promise<unknown>) => {
  const safe = p.catch((e) => console.error('background task failed:', e));
  try { EdgeRuntime!.waitUntil(safe); } catch (_) { /* local dev: runs un-awaited */ }
};
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/* ------------------------------------------------------------------ */
/*  Authentication (password -> signed token)                          */
/*  Secrets: ADMIN_PASSWORD, STAFF_PASSWORD, TOKEN_SECRET              */
/* ------------------------------------------------------------------ */
const SESSION_MS = 12 * 60 * 60 * 1000;
const enc = new TextEncoder();
const b64u = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64uStr = (s: string) => b64u(enc.encode(s));
const fromB64uStr = (s: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));

async function hmac(secret: string, data: string) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
}
async function safeEqual(a: string, b: string) {
  const [x, y] = await Promise.all([hmac('cmp', a), hmac('cmp', b)]);
  let d = x.length ^ y.length;
  for (let i = 0; i < Math.min(x.length, y.length); i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}
type Session = { r: 'admin' | 'staff' | 'warden' | 'principal' | 'official' | 'librarian' | 'student'; n: string; e: number; s?: 'ALL' | 'BOYS' | 'GIRLS'; u?: string; un?: string; v?: number; b?: string; cd?: boolean; sp?: string; dp?: string; yr?: string };
async function issueToken(s: Session, secret: string) {
  const body = b64uStr(JSON.stringify(s));
  return body + '.' + (await hmac(secret, body));
}
async function verifyToken(token: unknown, secret: string): Promise<Session | null> {
  try {
    const [body, sig] = String(token || '').split('.');
    if (!body || !sig || !(await safeEqual(sig, await hmac(secret, body)))) return null;
    const s = JSON.parse(fromB64uStr(body)) as Session;
    return s.e > Date.now() && ['admin', 'staff', 'warden', 'principal', 'official', 'librarian', 'student'].includes(s.r) ? s : null;
  } catch (_) {
    return null;
  }
}

/* Personal accounts: PBKDF2-SHA256 password hashes (the real password is never stored). */
const b64uToBytes = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
async function hashPassword(pw: string, salt?: string, iters = 100000) {
  const saltBytes = salt ? b64uToBytes(salt) : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: saltBytes, iterations: iters }, key, 256);
  return `pbkdf2$${iters}$${b64u(saltBytes)}$${b64u(bits)}`;
}
async function verifyPassword(pw: string, stored: string) {
  const [alg, it, salt] = String(stored || '').split('$');
  if (alg !== 'pbkdf2' || !it || !salt) return false;
  return safeEqual(await hashPassword(pw, salt, Number(it)), stored);
}
/* Enabled accounts and their token_version, cached 30 s per function instance (one tiny query, not one per scan).
   A disabled / deleted / password-reset account therefore stops working within about 30 seconds. */
let userCache: { at: number; map: Map<string, number> | null } = { at: 0, map: null };
async function userStillValid(db: any, uid: string, version: unknown) {
  const age = userCache.map ? Date.now() - userCache.at : Infinity;
  if (age <= 30000 && userCache.map!.get(uid) === version) return true;   // fast path: no database call
  /* Cache is old, empty, or does not match: re-read. A brand-new account (or one just changed) may not be cached yet.
     Only invalid tokens reach this line repeatedly, so valid traffic never pays for it. */
  const { data, error } = await db.from('app_users').select('id,token_version').eq('enabled', true);
  if (error) { console.error('app_users check failed:', error.message); return userCache.map ? userCache.map.get(uid) === version : true; }
  userCache = { at: Date.now(), map: new Map((data || []).map((x: any) => [x.id, x.token_version])) };
  return userCache.map!.get(uid) === version;
}

/* Shown by ping: confirms which code is really deployed. */
const BUILD = '2026-12-21-staff-dashboard';
const PUBLIC_ACTIONS = new Set(['ping', 'login', 'getPendingOutingCount', 'getPushKey', 'studentLogin', 'studentActivate']);
const STAFF_ACTIONS = new Set([
  'whoami', 'scan', 'manualEntry', 'getStudent', 'getContact', 'outingStatus',
  'getSettings', 'createOuting', 'generateDailyReport', 'generateMonthlyReport',
  'queryLogs', 'studentMaster', /* Gate Reports + Student Master pages: staff or admin */
  'studentCache', /* compact student list so the scanner can show the student instantly */
]);
/* Warden login (all hostels / boys hostel / girls hostel) may use ONLY these. Admin may use everything. */
const WARDEN_ACTIONS = new Set(['whoami', 'wardenDashboard', 'listWardenRemarks', 'saveWardenRemark', 'liftWardenRestriction', 'wardenListRequests', 'wardenDecideRequest']);
/* Everything else (dashboard, permissions, approvals, settings save, sync) is admin only. */

/* Hostel monitoring (warden, principal, other authorities) and the student portal. */
const NOTIF_ACTIONS = ['notifCount', 'notifList', 'notifSeen', 'pushSubscribe', 'pushUnsubscribe'];
const HOSTEL_ACTIONS = new Set(['whoami', 'getApproval', 'hostelOverview', 'hostelRequests', 'hostelMovements', 'hostelDecide', 'hostelSetStudentPassword', ...NOTIF_ACTIONS]);
const STUDENT_ACTIONS = new Set(['studentMe', 'studentRequests', 'studentApply', 'studentCancel', 'studentChangePassword', ...NOTIF_ACTIONS]);
const LIB_VIEW = new Set(['libOverview', 'libVisits', 'libLoans']);
const LIB_ACTIONS = new Set(['whoami', 'libLookup', 'libVisit', 'libCheckout', ...LIB_VIEW]);
/* Staff dashboard + attendance dashboard: admin, principal and every HOD / class incharge / other authority.
   Marking attendance (attSave) is checked again inside the handler: admin, HOD and class incharge only. */
const DASH_ACTIONS = new Set(['whoami', 'dashMeta', 'dashStudents', 'dashStudentDetail', 'attClass', 'attSave', 'repCreate', 'repList', 'repPhoto', 'dashFind']);
const USER_ROLES = ['staff', 'warden', 'principal', 'official', 'librarian', 'admin'];

/* Login roles: which secret holds the password, and what the token allows. */
const LOGIN_ROLES: Record<string, { r: 'admin' | 'staff' | 'warden'; s?: 'ALL' | 'BOYS' | 'GIRLS'; env: string }> = {
  admin: { r: 'admin', env: 'ADMIN_PASSWORD' },
  staff: { r: 'staff', env: 'STAFF_PASSWORD' },
  warden: { r: 'warden', s: 'ALL', env: 'WARDEN_PASSWORD' },
  warden_boys: { r: 'warden', s: 'BOYS', env: 'WARDEN_BOYS_PASSWORD' },
  warden_girls: { r: 'warden', s: 'GIRLS', env: 'WARDEN_GIRLS_PASSWORD' },
};
const groupOf = (g: unknown) => (/^\s*[fg]/i.test(String(g || '')) ? 'GIRLS' : /^\s*[mb]/i.test(String(g || '')) ? 'BOYS' : 'OTHER');
const inScope = (scope: string, g: unknown) => scope === 'ALL' || groupOf(g) === scope;
const isHostel = (v: unknown) => String(v || '').toLowerCase().includes('hostel');

/* ------------------------------------------------------------------ */
/*  Small helpers                                                      */
/* ------------------------------------------------------------------ */
const mask = (v: unknown) => (v ? '••••••' + String(v).slice(-4) : 'Not available');
const studentView = (s: any) => ({
  barcode: s.barcode_id, reg: s.register_no, name: s.student_name, gender: s.gender, dept: s.department,
  year: s.year, hostel: s.hostel_status, inst: s.institution, status: s.card_status,
  mobileMasked: mask(s.student_mobile), parentMasked: mask(s.parent_mobile),
});
const countBy = <T,>(arr: T[], fn: (x: T) => string) => {
  const m = new Map<string, T[]>();
  arr.forEach((x) => { const k = fn(x); (m.get(k) || m.set(k, []).get(k)!).push(x); });
  return m;
};

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (req.method !== 'POST') return out({ ok: false, message: 'Use POST.' }, 405);
  try {
    const t0 = Date.now();
    const p = await req.json();
    const url = Deno.env.get('SUPABASE_URL');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serviceKey) return out({ ok: false, message: 'Server configuration is incomplete. Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.' }, 500);
    const db = createClient(url, serviceKey, { auth: { persistSession: false } });
    const action = String(p.action || '');
    const code = String(p.code || p.barcode || p.outing?.barcode || '').trim();
    const tokenSecret = Deno.env.get('TOKEN_SECRET') || '';

    let auditSuffix = '';
    const audit = async (actor: string, act: string, target: string, details: Record<string, unknown> = {}) => {
      try { await db.from('system_audit').insert({ actor_id: actor + auditSuffix, action: act, target_id: target, details }); } catch (_) { /* never block */ }
    };

    /* ---------- public actions ---------- */
    if (action === 'ping') return out({ ok: true, backend: 'Supabase', time: nowISO(), version: BUILD });
    if (action === 'getPendingOutingCount') {
      const { count, error } = await db.from('outing_requests').select('request_id', { count: 'exact', head: true }).eq('status', 'PENDING');
      if (error) throw error;
      return out({ ok: true, pendingCount: count || 0 });
    }
    if (action === 'login' && p.username) {
      if (!tokenSecret) return out({ ok: false, message: 'Server not configured: TOKEN_SECRET missing.' }, 500);
      const uname = String(p.username).trim().toLowerCase().slice(0, 40);
      const { data: u, error: uErr } = await db.from('app_users').select('*').eq('username', uname).maybeSingle();
      if (uErr) return out({ ok: false, message: 'User accounts are not set up yet. Run supabase/migrations/202612030001_users.sql, or use a shared password login.' }, 500);
      if (u?.locked_until && new Date(u.locked_until).getTime() > Date.now()) {
        const mins = Math.ceil((new Date(u.locked_until).getTime() - Date.now()) / 60000);
        return out({ ok: false, code: 'LOCKED', message: `Too many wrong attempts. Try again in ${mins} minute(s), or ask the admin to unlock the account.` }, 429);
      }
      /* Unknown user: still do one hash so response time does not reveal which usernames exist. */
      const good = u ? await verifyPassword(String(p.password || ''), u.password_hash) : (await hashPassword('x'), false);
      if (!u || !good) {
        await sleep(500);
        if (u) {
          const n = (u.failed_count || 0) + 1;
          await db.from('app_users').update({ failed_count: n, locked_until: n >= 5 ? new Date(Date.now() + 10 * 60000).toISOString() : null }).eq('id', u.id);
        }
        await audit(uname, 'LOGIN_FAILED', 'user', {});
        return out({ ok: false, code: 'BAD_PASSWORD', message: 'Wrong username or password.' }, 401);
      }
      if (!u.enabled) return out({ ok: false, code: 'DISABLED', message: 'This account is disabled. Please contact the admin.' }, 403);
      await db.from('app_users').update({ failed_count: 0, locked_until: null, last_login_at: nowISO() }).eq('id', u.id);
      const session: Session = { r: u.role, n: u.display_name, e: Date.now() + SESSION_MS, u: u.id, un: u.username, v: u.token_version, cd: !!u.can_decide, sp: u.staff_position || undefined, dp: u.dept || undefined, yr: u.year || undefined, ...(u.role === 'warden' ? { s: u.warden_scope || 'ALL' } : {}) };
      await audit(`${u.display_name} (${u.username})`, 'LOGIN', 'user', { role: u.role });
      return out({ ok: true, role: u.role, scope: u.role === 'warden' ? (u.warden_scope || 'ALL') : 'ALL', name: u.display_name, username: u.username, token: await issueToken(session, tokenSecret), expiresAt: session.e });
    }
    if (action === 'login') {
      const cfg = LOGIN_ROLES[String(p.role)] || LOGIN_ROLES.staff;
      const expected = Deno.env.get(cfg.env) || '';
      if (!expected || !tokenSecret) return out({ ok: false, message: `Server not configured: set ${cfg.env} and TOKEN_SECRET in Edge Function secrets.` }, 500);
      const name = String(p.name || '').trim().slice(0, 40) || (cfg.r === 'admin' ? 'Admin' : cfg.r === 'warden' ? 'Warden' : 'Staff');
      if (!(await safeEqual(String(p.password || ''), expected))) {
        await sleep(800);
        await audit(name, 'LOGIN_FAILED', String(p.role || 'staff'), {});
        return out({ ok: false, code: 'BAD_PASSWORD', message: 'Wrong password.' }, 401);
      }
      const session: Session = { r: cfg.r, n: name, e: Date.now() + SESSION_MS, ...(cfg.s ? { s: cfg.s } : {}) };
      await audit(name, 'LOGIN', String(p.role || 'staff'), {});
      return out({ ok: true, role: cfg.r, scope: cfg.s || 'ALL', name, token: await issueToken(session, tokenSecret), expiresAt: session.e });
    }

    /* ---------- student portal login (separate from staff logins) ---------- */
    if (action === 'getPushKey') return out({ ok: true, publicKey: Deno.env.get('VAPID_PUBLIC_KEY') || '' });
    if (action === 'studentActivate' || action === 'studentLogin') {
      if (!tokenSecret) return out({ ok: false, message: 'Server not configured: TOKEN_SECRET missing.' }, 500);
      const bad = (m: string, c = 401) => out({ ok: false, code: 'BAD_LOGIN', message: m }, c);
      const clean = String(p.register || '').trim().replace(/[(),]/g, '').slice(0, 40);
      const reg = clean.toUpperCase().startsWith('STU') ? clean.slice(3) : clean;
      const { data: found } = clean ? await db.from('students').select('*').or(`barcode_id.eq.${clean},register_no.eq.${clean},register_no.eq.${reg}`).limit(1) : { data: null };
      const s: any = found?.[0] || null;
      const nums = (v: unknown) => String(v || '').split(/[,;/|]+/).map((x) => x.replace(/\D/g, '')).filter((x) => x.length >= 10).map((x) => x.slice(-10));
      const sessionFor = async (acct: any) => {
        const sess: Session = { r: 'student', n: s.student_name, e: Date.now() + 14 * 86400000, b: s.barcode_id, v: acct.token_version };
        return out({ ok: true, role: 'student', name: s.student_name, register: s.register_no, token: await issueToken(sess, tokenSecret), expiresAt: sess.e });
      };
      if (action === 'studentActivate') {
        const pw = String(p.password || '');
        if (pw.length < 6 || pw.length > 100) return bad('Password must be at least 6 characters.', 400);
        if (!s) { await sleep(500); return bad('Register number not found.', 404); }
        const { count: fails } = await db.from('system_audit').select('audit_id', { count: 'exact', head: true }).eq('action', 'STUDENT_ACTIVATE_FAILED').eq('target_id', s.barcode_id).gt('timestamp', new Date(Date.now() - 15 * 60000).toISOString());
        if ((fails || 0) >= 5) return bad('Too many wrong attempts. Try again after 15 minutes, or ask your warden.', 429);
        const { data: ex } = await db.from('student_accounts').select('barcode_id').eq('barcode_id', s.barcode_id).maybeSingle();
        if (ex) return bad('This account is already activated. Please log in. Forgot the password? Ask your warden to reset it.', 409);
        const m = String(p.mobile || '').replace(/\D/g, '').slice(-10);
        if (m.length !== 10 || !nums(s.student_mobile).includes(m)) {
          await sleep(500); await audit('student:' + s.register_no, 'STUDENT_ACTIVATE_FAILED', s.barcode_id, {});
          return bad('That mobile number does not match the one registered with the college. Ask your warden to activate your login.');
        }
        const { data: acct, error } = await db.from('student_accounts').insert({ barcode_id: s.barcode_id, register_no: s.register_no, password_hash: await hashPassword(pw), last_login_at: nowISO() }).select().single();
        if (error) return out({ ok: false, message: error.message + ' (Run supabase/migrations/202612170001_hostel_requests.sql first.)' }, 500);
        await audit('student:' + s.register_no, 'STUDENT_ACTIVATED', s.barcode_id, {});
        return sessionFor(acct);
      }
      const { data: a } = s ? await db.from('student_accounts').select('*').eq('barcode_id', s.barcode_id).maybeSingle() : { data: null };
      if (a?.locked_until && new Date(a.locked_until).getTime() > Date.now()) return bad('Too many wrong attempts. Try again in a few minutes.', 429);
      const good = a ? await verifyPassword(String(p.password || ''), a.password_hash) : (await hashPassword('x'), false);
      if (!a || !good) {
        await sleep(500);
        if (a) { const n = (a.failed_count || 0) + 1; await db.from('student_accounts').update({ failed_count: n, locked_until: n >= 5 ? new Date(Date.now() + 10 * 60000).toISOString() : null }).eq('barcode_id', a.barcode_id); }
        return bad(s && !a ? 'This login is not activated yet. Use "First time? Activate".' : 'Wrong register number or password.');
      }
      await db.from('student_accounts').update({ failed_count: 0, locked_until: null, last_login_at: nowISO() }).eq('barcode_id', a.barcode_id);
      return sessionFor(a);
    }

    /* ---------- everything below needs a valid session ---------- */
    if (!tokenSecret) return out({ ok: false, message: 'Server not configured: TOKEN_SECRET missing.' }, 500);
    const session = await verifyToken(p.token || p.staffToken, tokenSecret);
    if (!session) return out({ ok: false, code: 'AUTH', message: 'Please log in again.' }, 401);
    if (session.u && !(await userStillValid(db, session.u, session.v))) return out({ ok: false, code: 'AUTH', message: 'Your account was changed or disabled. Please log in again.' }, 401);
    if (session.r === 'student') {
      const { data: acct } = await db.from('student_accounts').select('token_version').eq('barcode_id', String(session.b || '')).maybeSingle();
      if (!acct || acct.token_version !== session.v) return out({ ok: false, code: 'AUTH', message: 'Please log in again.' }, 401);
    }
    if (session.un) auditSuffix = ` (${session.un})`;
    const roleOk = session.r === 'admin' ? true
      : session.r === 'warden' ? (WARDEN_ACTIONS.has(action) || HOSTEL_ACTIONS.has(action))
      : session.r === 'staff' ? STAFF_ACTIONS.has(action)
      : session.r === 'student' ? STUDENT_ACTIONS.has(action)
      : session.r === 'librarian' ? LIB_ACTIONS.has(action)
      : (HOSTEL_ACTIONS.has(action) || LIB_VIEW.has(action) || DASH_ACTIONS.has(action)); /* principal, other authorities: hostel + view-only library + staff / attendance dashboards */
    if (!roleOk) {
      return out({ ok: false, code: 'FORBIDDEN', message: session.r === 'staff' && WARDEN_ACTIONS.has(action) ? 'Warden or Admin login required for this action.' : 'Admin login required for this action.' }, 403);
    }
    const actor = session.n;
    const canDecide = session.r === 'admin' || session.r === 'warden' || session.r === 'principal' || (session.r === 'official' && !!session.cd);
    if (action === 'whoami') return out({ ok: true, role: session.r, scope: session.s || 'ALL', name: session.n, expiresAt: session.e, canDecide, position: session.sp || '', dept: session.dp || '', year: session.yr || '' });

    /* ---------- shared data helpers ---------- */
    const studentFor = async (c: string) => {
      const clean = c.trim().replace(/[(),]/g, '');
      const reg = clean.toUpperCase().startsWith('STU') ? clean.slice(3) : clean;
      const { data, error } = await db.from('students').select('*').or(`barcode_id.eq.${clean},register_no.eq.${clean},register_no.eq.${reg}`).limit(1);
      if (error) throw error;
      return data?.[0] || null;
    };
    const studentsByBarcode = async (ids: string[]) => {
      const map = new Map<string, any>();
      const uniq = [...new Set(ids.filter(Boolean))];
      for (let i = 0; i < uniq.length; i += 150) {
        const { data } = await db.from('students').select('*').in('barcode_id', uniq.slice(i, i + 150));
        (data || []).forEach((s: any) => map.set(s.barcode_id, s));
      }
      return map;
    };
    /* Supabase returns max 1000 rows per request, so page through. build() must return a fresh, ordered query. */
    const fetchAll = async (build: () => any, max = 50000) => {
      const size = 1000; const rows: any[] = [];
      for (let from = 0; from < max; from += size) {
        const { data, error } = await build().range(from, from + size - 1);
        if (error) throw error;
        rows.push(...(data || []));
        if (!data || data.length < size) break;
      }
      return rows;
    };

    /* ---------- hostel requests: notifications, web push, gate integration ---------- */
    let pushMod: any = null;
    const initPush = async () => {
      if (pushMod !== null) return pushMod || null;
      try {
        const pub = Deno.env.get('VAPID_PUBLIC_KEY'), priv = Deno.env.get('VAPID_PRIVATE_KEY');
        if (!pub || !priv) { pushMod = false; return null; }
        const m: any = (await import('npm:web-push@3.6.7')).default;
        m.setVapidDetails(Deno.env.get('VAPID_SUBJECT') || 'mailto:admin@tec.edu', pub, priv);
        pushMod = m; return m;
      } catch (e) { console.error('web-push unavailable:', e); pushMod = false; return null; }
    };
    type Viewer = { audience: 'STAFF' | 'STUDENT'; scope?: string; barcode?: string; hostelOnly?: boolean; uid?: string; positioned?: boolean };
    const notifFilter = (q: any, v: Viewer) => {
      if (v.audience === 'STUDENT') return q.eq('target_type', 'STUDENT').eq('target_barcode', v.barcode);
      q = q.eq('target_type', 'STAFF');
      if (v.uid) q = v.positioned ? q.eq('target_user', v.uid) : q.or(`and(target_user.is.null,scope_kind.eq.HOSTEL),target_user.eq.${v.uid}`);
      else q = q.is('target_user', null).eq('scope_kind', 'HOSTEL');
      if (v.hostelOnly) q = q.eq('student_type', 'HOSTEL');   // wardens see hostel students only
      return v.scope && v.scope !== 'ALL' ? q.eq('grp', v.scope) : q;
    };
    const seenAtOf = async (key: string) => {
      const { data } = await db.from('notification_seen').select('seen_at').eq('viewer_key', key).maybeSingle();
      return (data?.seen_at as string) || new Date(Date.now() - 3 * 86400000).toISOString();
    };
    const unreadCount = async (key: string, v: Viewer) => {
      const seen = await seenAtOf(key);
      const { count } = await notifFilter(db.from('hostel_notifications').select('id', { count: 'exact', head: true }), v).gt('created_at', seen);
      return count || 0;
    };
    const pushTo = async (subs: any[], build: (s: any) => Promise<Record<string, unknown>>) => {
      if (!subs.length) return;
      const wp = await initPush(); if (!wp) return;
      await Promise.all(subs.map(async (s) => {
        try { await wp.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, JSON.stringify(await build(s)), { TTL: 86400, urgency: 'high' }); }
        catch (e: any) {
          if (e?.statusCode === 404 || e?.statusCode === 410) await db.from('push_subscriptions').delete().eq('endpoint', s.endpoint);
          else console.error('push failed:', e?.statusCode || e?.message);
        }
      }));
    };
    const subViewer = (s: any): Viewer => (s.audience === 'STUDENT' ? { audience: 'STUDENT', barcode: s.barcode_id } : { audience: 'STAFF', scope: s.scope || 'ALL', hostelOnly: s.role === 'warden', uid: s.user_id || undefined, positioned: !!s.positioned });
    /* Saves the notification, then pushes it to every subscribed phone / computer (with the unread number for the app badge). */
    const notifyStaff = async (grp: string, kind: string, title: string, body: string, requestId: string, studentType = 'HOSTEL') => {
      await db.from('hostel_notifications').insert({ target_type: 'STAFF', grp, kind, title, body, request_id: requestId, student_type: studentType, scope_kind: 'HOSTEL' });
      const { data: subs } = await db.from('push_subscriptions').select('*').eq('audience', 'STAFF');
      await pushTo((subs || []).filter((s: any) => !s.positioned && (s.scope === 'ALL' || s.scope === grp) && (studentType === 'HOSTEL' || s.role !== 'warden')), async (s) => ({ title, body, url: 'hostel.html', tag: 'req-' + requestId, count: await unreadCount(s.viewer_key, subViewer(s)) }));
    };
    const notifyStudent = async (barcode: string, kind: string, title: string, body: string, requestId: string) => {
      await db.from('hostel_notifications').insert({ target_type: 'STUDENT', target_barcode: barcode, kind, title, body, request_id: requestId });
      const { data: subs } = await db.from('push_subscriptions').select('*').eq('audience', 'STUDENT').eq('barcode_id', barcode);
      await pushTo(subs || [], async (s) => ({ title, body, url: './', tag: 'req-' + requestId, count: await unreadCount(s.viewer_key, subViewer(s)) }));
    };
    /* ---------- college permission routing: class incharge -> HOD -> principal ---------- */
    const LEVELS = ['CLASS_INCHARGE', 'HOD', 'PRINCIPAL'];
    const LEVEL_NAME: Record<string, string> = { CLASS_INCHARGE: 'Class incharge', HOD: 'HOD', PRINCIPAL: 'Principal' };
    const nrm = (v: unknown) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
    let staffCache: any[] | null = null;
    const getStaff = async () => {
      if (staffCache) return staffCache;
      const { data } = await db.from('app_users').select('id,display_name,role,staff_position,dept,year').eq('enabled', true).in('role', ['official', 'principal']);
      return (staffCache = data || []);
    };
    /* level 1 = class incharge (department + year), 2 = HOD (department), 3 = principal */
    const staffAt = (staff: any[], level: number, r: { department?: string; year?: string }) => staff.filter((u: any) =>
      level === 3 ? u.role === 'principal'
      : level === 2 ? u.role === 'official' && u.staff_position === 'HOD' && nrm(u.dept) === nrm(r.department)
      : u.role === 'official' && u.staff_position === 'CLASS_INCHARGE' && nrm(u.dept) === nrm(r.department) && nrm(u.year) === nrm(r.year));
    const firstLevel = (staff: any[], r: any) => { for (let l = 1; l < 3; l++) if (staffAt(staff, l, r).length) return l; return 3; };
    const nextLevel = (staff: any[], from: number, r: any) => { for (let l = from + 1; l < 3; l++) if (staffAt(staff, l, r).length) return l; return 3; };
    const routeOf = (staff: any[], r: any) => ({ ci: staffAt(staff, 1, r).map((u: any) => u.display_name), hod: staffAt(staff, 2, r).map((u: any) => u.display_name), principal: staffAt(staff, 3, r).map((u: any) => u.display_name) });
    /* true = every level must approve in order (Approve & send on). false = each authority may approve directly or send on. */
    const getChain = async () => !!(await db.from('system_settings').select('value').eq('key', 'approval').maybeSingle()).data?.value?.chainEnabled;
    const notifyUsers = async (ids: string[], r: any, kind: string, title: string, body: string) => {
      if (!ids.length) return;
      await db.from('hostel_notifications').insert(ids.map((id) => ({ target_type: 'STAFF', target_user: id, grp: r.grp, student_type: r.student_type, scope_kind: 'COLLEGE', kind, title, body, request_id: r.id })));
      const { data: subs } = await db.from('push_subscriptions').select('*').eq('audience', 'STAFF').in('user_id', ids);
      await pushTo(subs || [], async (s) => ({ title, body, url: 'hostel.html', tag: 'req-' + r.id, count: await unreadCount(s.viewer_key, subViewer(s)) }));
    };
    const shortDT = (v: unknown) => (v ? istDate(v) + ' ' + istTime(v).slice(0, 5) : '');
    const TYPE_LABEL: Record<string, string> = { LEAVE: 'Leave', PERMISSION: 'Permission', OUTING: 'Outing' };
    /* Gate scan: an approved request lets a hostel student go OUT (when warden approval is switched on); IN is allowed for a student who left on a request. */
    const hostelPermit = async (barcode: string, dir: string) => {
      const q = db.from('hostel_requests').select('id').eq('barcode_id', barcode).limit(1);
      const { data } = dir === 'OUT'
        ? await q.eq('status', 'APPROVED').lte('from_at', new Date(Date.now() + 3600000).toISOString()).gte('to_at', nowISO())
        : await q.eq('status', 'OUT');
      return !!data?.length;
    };
    /* Runs after the scan response: marks the request OUT / COMPLETED so wardens see real movement. */
    const trackHostel = async (s: any, dir: string) => {
      const now = nowISO(), host = isHostel(s.hostel_status);
      if (dir === 'OUT') {
        const { data } = await db.from('hostel_requests').select('id').eq('barcode_id', s.barcode_id).eq('status', 'APPROVED').lte('from_at', new Date(Date.now() + 3600000).toISOString()).gte('to_at', now).order('from_at').limit(1);
        if (data?.[0]) await db.from('hostel_requests').update({ status: host ? 'OUT' : 'COMPLETED', actual_out_at: now, updated_at: now }).eq('id', data[0].id).eq('status', 'APPROVED');
        return;
      }
      const { data } = await db.from('hostel_requests').select('*').eq('barcode_id', s.barcode_id).eq('status', 'OUT').order('actual_out_at', { ascending: false }).limit(1);
      const r = data?.[0]; if (!r) return;
      await db.from('hostel_requests').update({ status: 'COMPLETED', actual_in_at: now, updated_at: now }).eq('id', r.id);
      const late = Date.now() > new Date(r.to_at).getTime() + 15 * 60000;
      await notifyStudent(s.barcode_id, 'RETURNED', 'Return recorded', `Your return at the gate was recorded at ${shortDT(now)}.`, r.id);
      if (late) await notifyStaff(r.grp || groupOf(s.gender), 'LATE_RETURN', `Late return: ${s.student_name}`, `${TYPE_LABEL[r.request_type]} was due back ${shortDT(r.to_at)}; returned ${shortDT(now)}.`, r.id);
    };

    /* ---------- Google Sheets mirror ---------- */
    const postMirror = async (payload: Record<string, unknown>) => {
      const mirrorUrl = Deno.env.get('GOOGLE_SHEETS_WEBAPP_URL'); const token = Deno.env.get('GOOGLE_SHEETS_TOKEN');
      if (!mirrorUrl || !token) throw new Error('Sheets mirror is not configured (GOOGLE_SHEETS_WEBAPP_URL / GOOGLE_SHEETS_TOKEN).');
      const response = await fetch(mirrorUrl, {
        method: 'POST', redirect: 'follow', headers: { 'content-type': 'text/plain;charset=utf-8' },
        body: JSON.stringify({ ...payload, token }), signal: AbortSignal.timeout(15000),
      });
      const body = await response.text(); let parsed: any;
      try { parsed = JSON.parse(body); } catch { parsed = { ok: false, error: body.slice(0, 300) }; }
      if (!response.ok || parsed.ok === false) throw new Error(parsed.error || `Sheets HTTP ${response.status}`);
    };
    const markLogs = async (ids: string[], ok: boolean, err: string | null) => {
      if (!ids.length) return;
      await db.from('gate_logs').update({ sheets_synced: ok, sheets_sync_error: err }).in('id', ids);
    };
    const enqueueAndMirror = async (entityType: string, entityId: string, mirrorAction: string, payload: Record<string, unknown>) => {
      const { data: q, error: qErr } = await db.from('sheets_sync_queue')
        .upsert({ entity_type: entityType, entity_id: entityId, action: mirrorAction, payload, status: 'PENDING', updated_at: nowISO() }, { onConflict: 'entity_type,entity_id,action' })
        .select().maybeSingle();
      if (qErr) return { synced: false, error: 'Could not queue Sheets mirror: ' + qErr.message };
      try {
        await postMirror(payload);
        if (q?.id) await db.from('sheets_sync_queue').update({ status: 'DONE', attempts: (q.attempts || 0) + 1, last_error: null, updated_at: nowISO() }).eq('id', q.id);
        if (entityType === 'gate_logs') await markLogs([entityId], true, null);
        return { synced: true };
      } catch (e) {
        if (q?.id) await db.from('sheets_sync_queue').update({ status: 'FAILED', attempts: (q.attempts || 0) + 1, last_error: String(e), updated_at: nowISO() }).eq('id', q.id);
        if (entityType === 'gate_logs') await markLogs([entityId], false, String(e).slice(0, 300));
        return { synced: false, queued: true, error: String(e) };
      }
    };

    /* ---------- log filters (IST aware) ---------- */
    const logFilters = (q: any, f: any) => {
      if (DATE_RE.test(f.fromDate || '')) q = q.gte('timestamp', `${f.fromDate}T00:00:00+05:30`);
      if (DATE_RE.test(f.toDate || '')) q = q.lt('timestamp', new Date(Date.parse(`${f.toDate}T00:00:00+05:30`) + 86400000).toISOString());
      if (f.direction) q = q.eq('direction', f.direction);
      if (f.department) q = q.eq('department', f.department);
      if (f.year) q = q.eq('year', f.year);
      if (f.gate) q = q.ilike('gate', '%' + String(f.gate).replace(/[%,()]/g, ' ') + '%');
      if (f.activity) q = q.eq('activity', f.activity);
      if (f.reason) q = q.ilike('reason', '%' + String(f.reason).replace(/[%,()]/g, ' ') + '%');
      if (f.method) q = q.eq('method', f.method);
      if (f.scannedBy) q = q.ilike('scanned_by', '%' + String(f.scannedBy).replace(/[%,()]/g, ' ') + '%');
      if (f.student) { const t = String(f.student).replace(/[%,()]/g, ' '); q = q.or(`student_name.ilike.%${t}%,register_no.ilike.%${t}%,barcode_id.ilike.%${t}%`); }
      return q;
    };

    /* ================= STUDENT LOOKUP ================= */
    if (action === 'studentCache') {
      const rows = await fetchAll(() => db.from('students').select('barcode_id,register_no,student_name,gender,department,year,hostel_status,institution,card_status').order('barcode_id'), 20000);
      return out({ ok: true, at: nowISO(), students: rows.map((x) => [x.barcode_id, x.register_no, x.student_name, x.gender, x.department, x.year, x.hostel_status, x.institution, x.card_status]) });
    }
    if (action === 'getStudent') {
      const s = await studentFor(code);
      if (!s) return out({ ok: true, found: false, message: 'Student not found.' });
      return out({ ok: true, found: true, student: studentView(s) });
    }
    if (action === 'getContact') {
      const s = await studentFor(code);
      if (!s) return out({ ok: false, message: 'Student not found.' });
      await audit(actor, 'PHONE_VIEWED', s.barcode_id, { student: s.register_no });
      return out({ ok: true, mobile: s.student_mobile || '', parentMobile: s.parent_mobile || '' });
    }

    /* ================= SCAN / MANUAL ENTRY ================= */
    if (action === 'scan' || action === 'manualEntry') {
      /* ROUND 1 (parallel): student lookup and warden setting do not depend on each other. */
      const [s, settingRes] = await Promise.all([
        studentFor(code),
        db.from('system_settings').select('value').eq('key', 'warden').maybeSingle(),
      ]);
      if (!s) return out({ ok: false, found: false, message: 'Student not found.' });
      const st = studentView(s);
      if (String(s.card_status || 'ACTIVE').toUpperCase() !== 'ACTIVE') return out({ ok: false, student: st, message: 'Inactive card. Contact the administrator.' });

      let direction = String(p.direction || '').toUpperCase();
      let needAuto = false;
      if (action === 'manualEntry') direction = String(p.direction || 'IN').toUpperCase();
      else if (['IN', 'OUT'].includes(String(p.mode || '').toUpperCase())) direction = String(p.mode).toUpperCase();
      else if (!['IN', 'OUT'].includes(direction)) needAuto = true;

      const ws = settingRes.data?.value || {};
      const wardenOn = !!ws.wardenEnabled && String(s.hostel_status || '').toLowerCase().includes('hostel');
      const wardenApplies = (d: string) => wardenOn && (ws.wardenScope === 'BOTH' || ws.wardenScope === d);
      const fetchOuting = (d: string) => db.from('outing_requests').select('*').eq('barcode_id', s.barcode_id).eq('request_type', d).order('created_at', { ascending: false }).limit(1);

      /* ROUND 2 (parallel): ONE gate_logs query serves both the 10-second duplicate check and the
         auto IN/OUT decision; the outing request is prefetched when the direction is already known. */
      const [lastRes, outingRes, ruleRes] = await Promise.all([
        db.from('gate_logs').select('id,timestamp,direction').eq('barcode_id', s.barcode_id).order('timestamp', { ascending: false }).limit(1),
        !needAuto && wardenApplies(direction) ? fetchOuting(direction) : Promise.resolve(null),
        /* Warden "not permitted" rules exist only for hostel students, so day scholars skip this query. */
        isHostel(s.hostel_status)
          ? db.from('warden_remarks').select('id,restriction,remark,valid_until,created_by').eq('barcode_id', s.barcode_id).eq('active', true).in('restriction', ['BLOCK_OUT', 'BLOCK_IN', 'BLOCK_BOTH'])
          : Promise.resolve(null),
      ]);
      if (lastRes.error) throw lastRes.error;
      const last = lastRes.data?.[0];
      if (last && Date.now() - new Date(last.timestamp).getTime() < 10000) return out({ ok: false, duplicate: true, student: st, message: 'This student was scanned in the last 10 seconds.' });

      if (needAuto) {
        const dayStart = new Date(indiaDay() + 'T00:00:00+05:30').getTime();
        const lastToday = last && new Date(last.timestamp).getTime() >= dayStart ? last : null;
        direction = lastToday ? (lastToday.direction === 'IN' ? 'OUT' : 'IN') : (String(p.autoStart || 'OUT').toUpperCase() === 'IN' ? 'IN' : 'OUT');
      }
      if (!['IN', 'OUT'].includes(direction)) return out({ ok: false, student: st, message: 'Direction must be IN or OUT.' });

      /* Warden said this student must not go OUT / come IN: refuse and record the attempt. */
      if (ruleRes?.error) console.error('warden_remarks check failed (run the warden SQL migration):', ruleRes.error.message);
      const rule = (ruleRes?.data || []).find((r: any) => (!r.valid_until || r.valid_until >= indiaDay()) && (r.restriction === 'BLOCK_BOTH' || r.restriction === 'BLOCK_' + direction));
      if (rule) {
        background((async () => {
          await db.from('warden_blocked_attempts').insert({
            barcode_id: s.barcode_id, register_no: s.register_no, student_name: s.student_name, gender: s.gender, department: s.department, year: s.year,
            direction, gate: p.gate || 'Main Gate', restriction: rule.restriction, remark: rule.remark, remark_id: rule.id, scanned_by: actor || p.device || 'Scanner',
          });
        })());
        return out({ ok: false, blocked: true, student: st, direction, message: `NOT PERMITTED to go ${direction} - Warden remark: ${rule.remark}` });
      }

      /* Optional hostel warden approval (only hostel students, only when enabled) */
      if (wardenApplies(direction) && !(await hostelPermit(s.barcode_id, direction))) {
        const requests = (outingRes ?? await fetchOuting(direction)).data;
        let request = requests?.[0];
        if (!request || ['REJECTED', 'RETURNED', 'CANCELLED'].includes(String(request.status))) {
          const created = { request_id: 'OUT-' + crypto.randomUUID().slice(0, 8), barcode_id: s.barcode_id, register_no: s.register_no, student_name: s.student_name, department: s.department, reason: 'Gate scan permission request', destination: '', requested_departure: nowISO(), expected_return: null, request_type: direction, status: 'PENDING', remarks: 'Automatically created by gate scanner' };
          const { data: newRequest, error: createError } = await db.from('outing_requests').insert(created).select().single();
          if (createError) throw createError;
          request = newRequest;
          background(enqueueAndMirror('outing_requests', String(request.request_id), 'outingMirror', { action: 'outingMirror', row: request }));
        }
        if (request.status === 'PENDING') return out({ ok: false, pending: true, student: st, message: 'Warden permission requested. Wait for approval, then scan the ID again.' });
        if (request.status !== 'APPROVED') return out({ ok: false, student: st, message: 'Warden permission is not approved.' });
      }

      /* ROUND 3: save the scan */
      const row = {
        barcode_id: s.barcode_id, register_no: s.register_no, student_name: s.student_name, gender: s.gender, department: s.department,
        year: s.year, hostel_status: s.hostel_status, institution: s.institution, direction, gate: p.gate || 'Main Gate',
        scanned_by: actor || p.device || 'Scanner', device_id: p.device || null, activity: p.activity || 'Gate Entry',
        reason: p.reason || null, remarks: p.remarks || null, books_taken: Number(p.booksTaken || 0), books_returned: Number(p.booksReturned || 0),
        method: action === 'manualEntry' ? 'MANUAL' : (p.method || 'SCAN'), activity_type: p.activityType || null,
      };
      const { data: log, error } = await db.from('gate_logs').insert(row).select().single();
      if (error) return out({ ok: false, student: st, message: error.message });

      /* Google Sheets mirror runs AFTER the response (queue + Apps Script + status updates).
         If it fails, gate_logs.sheets_synced stays false and retrySheetsSync / backfillSheets pick it up. */
      const mAction = action === 'manualEntry' ? 'manualMirror' : 'scanMirror';
      background(enqueueAndMirror('gate_logs', String(log.id), mAction, { action: mAction, row: withIST(log) }));
      background(trackHostel(s, direction));
      return out({
        ok: true, student: st, direction,
        timestamp: new Date(log.timestamp).toLocaleString('en-IN', { timeZone: TZ }),
        message: ' Saved.',
        sheetsSynced: false, sheetsQueued: true, serverMs: Date.now() - t0,
      });
    }

    /* ================= WARDEN DASHBOARD ================= */
    const scope = session.r === 'warden' ? (session.s || 'ALL') : 'ALL';
    const remView = (r: any) => ({ id: r.id, restriction: r.restriction, remark: r.remark, validUntil: r.valid_until, by: r.created_by, at: r.created_at });

    if (action === 'wardenDashboard') {
      const day = DATE_RE.test(String(p.date || '')) ? String(p.date) : indiaDay();
      const today = indiaDay();
      /* Hostel students only (Hostel in hostel_status), limited to the warden's hostel. */
      const studs = (await fetchAll(() => db.from('students').select('barcode_id,register_no,student_name,gender,department,year,hostel_status,institution,card_status').ilike('hostel_status', '%hostel%').order('student_name').order('barcode_id')))
        .filter((x) => inScope(scope, x.gender));
      const ids = new Set(studs.map((x) => x.barcode_id));
      const [logsAll, remRes, blkRes, pendRes] = await Promise.all([
        fetchAll(() => db.from('gate_logs').select('id,timestamp,barcode_id,register_no,student_name,gender,department,year,direction,gate,scanned_by,method,reason,remarks').eq('scan_day', day).ilike('hostel_status', '%hostel%').order('timestamp', { ascending: false }).order('id'), 20000),
        db.from('warden_remarks').select('*').eq('active', true).order('created_at', { ascending: false }).limit(3000),
        db.from('warden_blocked_attempts').select('*').eq('scan_day', day).order('timestamp', { ascending: false }).limit(1000),
        db.from('outing_requests').select('barcode_id').eq('status', 'PENDING').limit(3000),
      ]);
      const logs = logsAll.filter((x) => ids.has(x.barcode_id));
      const latest = new Map<string, any>();
      logs.forEach((x) => { if (!latest.has(x.barcode_id)) latest.set(x.barcode_id, x); });
      const remBy = new Map<string, any[]>();
      (remRes.error ? [] : remRes.data || []).filter((r: any) => ids.has(r.barcode_id) && (!r.valid_until || r.valid_until >= today))
        .forEach((r: any) => (remBy.get(r.barcode_id) || remBy.set(r.barcode_id, []).get(r.barcode_id)!).push(r));
      const students = studs.map((x) => {
        const l = latest.get(x.barcode_id); const rems = remBy.get(x.barcode_id) || []; const block = rems.find((r) => r.restriction !== 'NOTE');
        return {
          barcode: x.barcode_id, reg: x.register_no, name: x.student_name, group: groupOf(x.gender), dept: x.department, year: x.year, cardStatus: x.card_status,
          status: l ? l.direction : 'NOT_SCANNED', lastTime: l ? istTime(l.timestamp) : '', gate: l?.gate || '',
          block: block ? remView(block) : null, remarks: rems.map(remView),
        };
      });
      const count = (g: string) => {
        const a = students.filter((x) => g === 'ALL' || x.group === g);
        return { total: a.length, in: a.filter((x) => x.status === 'IN').length, out: a.filter((x) => x.status === 'OUT').length, notScanned: a.filter((x) => x.status === 'NOT_SCANNED').length, restricted: a.filter((x) => x.block).length };
      };
      const groupById = new Map<string, string>(studs.map((x: any) => [x.barcode_id, groupOf(x.gender)] as [string, string]));
      const pendRows = (pendRes.error ? [] : pendRes.data || []).filter((x: any) => groupById.has(x.barcode_id));
      const pendBy = (g: string) => pendRows.filter((x: any) => g === 'ALL' || groupById.get(x.barcode_id) === g).length;
      const blocked = (blkRes.error ? [] : blkRes.data || []).filter((x: any) => ids.has(x.barcode_id))
        .map((x: any) => ({ id: x.id, date: istDate(x.timestamp), time: istTime(x.timestamp), reg: x.register_no, name: x.student_name, group: groupOf(x.gender), dept: x.department, year: x.year, direction: x.direction, gate: x.gate, restriction: x.restriction, remark: x.remark, by: x.scanned_by }));
      return out({
        ok: true, day, today, scope,
        warning: remRes.error ? 'Warden tables are missing. Run supabase/migrations/202612020001_warden.sql in the Supabase SQL Editor.' : '',
        summary: { ALL: count('ALL'), BOYS: count('BOYS'), GIRLS: count('GIRLS'), blockedAttempts: blocked.length },
        pending: { ALL: pendBy('ALL'), BOYS: pendBy('BOYS'), GIRLS: pendBy('GIRLS') },
        students, blocked,
        events: logs.slice(0, 3000).map((x) => ({ id: x.id, date: istDate(x.timestamp), time: istTime(x.timestamp), reg: x.register_no, name: x.student_name, group: groupOf(x.gender), dept: x.department, year: x.year, direction: x.direction, gate: x.gate, by: x.scanned_by, method: x.method, reason: x.reason || '' })),
      });
    }
    if (action === 'listWardenRemarks') {
      let q = db.from('warden_remarks').select('*').order('created_at', { ascending: false }).limit(500);
      if (p.barcode) q = q.eq('barcode_id', String(p.barcode));
      const { data, error } = await q;
      if (error) return out({ ok: false, message: error.message });
      const today = indiaDay();
      return out({
        ok: true,
        remarks: (data || []).filter((r: any) => inScope(scope, r.gender)).map((r: any) => ({
          id: r.id, createdAt: r.created_at, barcode: r.barcode_id, reg: r.register_no, name: r.student_name, group: groupOf(r.gender),
          restriction: r.restriction, remark: r.remark, validUntil: r.valid_until, active: r.active && (!r.valid_until || r.valid_until >= today),
          by: r.created_by, liftedBy: r.lifted_by, liftedAt: r.lifted_at,
        })),
      });
    }
    if (action === 'saveWardenRemark') {
      const restriction = String(p.restriction || 'NOTE');
      if (!['NOTE', 'BLOCK_OUT', 'BLOCK_IN', 'BLOCK_BOTH'].includes(restriction)) return out({ ok: false, message: 'Invalid remark type.' });
      const remark = String(p.remark || '').trim().slice(0, 300);
      if (!remark) return out({ ok: false, message: 'Please write the warden remark.' });
      const validUntil = DATE_RE.test(String(p.validUntil || '')) ? String(p.validUntil) : null;
      if (validUntil && validUntil < indiaDay()) return out({ ok: false, message: 'Valid-until date is in the past.' });
      const s = await studentFor(String(p.barcode || ''));
      if (!s) return out({ ok: false, message: 'Student not found.' });
      if (!isHostel(s.hostel_status)) return out({ ok: false, message: 'Warden remarks are only for hostel students.' });
      if (!inScope(scope, s.gender)) return out({ ok: false, message: 'This student is not in your hostel.' }, 403);
      /* A new "not permitted" rule replaces the old one for that student. */
      if (restriction !== 'NOTE') {
        await db.from('warden_remarks').update({ active: false, lifted_by: actor + ' (replaced)', lifted_at: nowISO() }).eq('barcode_id', s.barcode_id).eq('active', true).neq('restriction', 'NOTE');
      }
      const { data, error } = await db.from('warden_remarks').insert({ barcode_id: s.barcode_id, register_no: s.register_no, student_name: s.student_name, gender: s.gender, restriction, remark, valid_until: validUntil, created_by: actor }).select().single();
      if (error) return out({ ok: false, message: error.message + ' (Run supabase/migrations/202612020001_warden.sql first.)' });
      await audit(actor, 'WARDEN_' + restriction, s.barcode_id, { remark, validUntil });
      return out({ ok: true, remark: remView(data) });
    }
    if (action === 'liftWardenRestriction') {
      const { data: row, error: e1 } = await db.from('warden_remarks').select('*').eq('id', String(p.id || '')).maybeSingle();
      if (e1) return out({ ok: false, message: e1.message });
      if (!row) return out({ ok: false, message: 'Remark not found.' });
      if (!inScope(scope, row.gender)) return out({ ok: false, message: 'This student is not in your hostel.' }, 403);
      const { error } = await db.from('warden_remarks').update({ active: false, lifted_by: actor, lifted_at: nowISO() }).eq('id', row.id);
      if (error) return out({ ok: false, message: error.message });
      await audit(actor, 'WARDEN_LIFTED', row.barcode_id, { was: row.restriction });
      return out({ ok: true });
    }

    /* ================= WARDEN: PERMISSION REQUESTS ================= */
    const hostelStudents = async () => (await fetchAll(() => db.from('students').select('barcode_id,register_no,student_name,gender,department,year,hostel_status').ilike('hostel_status', '%hostel%').order('student_name').order('barcode_id'))).filter((x) => inScope(scope, x.gender));

    if (action === 'wardenListRequests') {
      const want = String(p.status || '');
      const [reqRes, studs, setRes] = await Promise.all([
        db.from('outing_requests').select('*').order('created_at', { ascending: false }).limit(2000),
        hostelStudents(),
        db.from('system_settings').select('value').eq('key', 'warden').maybeSingle(),
      ]);
      if (reqRes.error) return out({ ok: false, message: reqRes.error.message });
      const by = new Map<string, any>(studs.map((x: any) => [x.barcode_id, x] as [string, any]));
      const rows = (reqRes.data || []).filter((x: any) => by.has(x.barcode_id) && (!want || x.status === want)).slice(0, 600);
      return out({
        ok: true, wardenEnabled: !!setRes.data?.value?.wardenEnabled, wardenScope: setRes.data?.value?.wardenScope || 'OUT',
        requests: rows.map((x: any) => {
          const s = by.get(x.barcode_id);
          return {
            id: x.request_id, type: x.request_type, status: x.status, reg: x.register_no, name: x.student_name, group: groupOf(s.gender), dept: s.department, year: s.year,
            reason: x.reason || '', destination: x.destination || '', createdAt: x.created_at, requestedDeparture: x.requested_departure, expectedReturn: x.expected_return,
            decidedBy: x.approved_by || '', decisionAt: x.decision_at, actualReturn: x.actual_return, remarks: x.remarks || '',
          };
        }),
      });
    }
    if (action === 'wardenDecideRequest') {
      const status = String(p.status || '');
      if (!['APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED'].includes(status)) return out({ ok: false, message: 'Status must be APPROVED, REJECTED, RETURNED or CANCELLED.' });
      const { data: row, error: e1 } = await db.from('outing_requests').select('*').eq('request_id', String(p.requestId || '')).maybeSingle();
      if (e1) return out({ ok: false, message: e1.message });
      if (!row) return out({ ok: false, message: 'Request not found.' });
      const s = await studentFor(String(row.barcode_id || ''));
      if (!s || !isHostel(s.hostel_status)) return out({ ok: false, message: 'This request is not for a hostel student.' }, 403);
      if (!inScope(scope, s.gender)) return out({ ok: false, message: 'This student is not in your hostel.' }, 403);
      const allowedNext: Record<string, string[]> = { PENDING: ['APPROVED', 'REJECTED', 'CANCELLED'], APPROVED: ['RETURNED', 'CANCELLED'] };
      if (!(allowedNext[row.status] || []).includes(status)) return out({ ok: false, message: `This request is already ${row.status}; it cannot be set to ${status}.` });
      const patch: any = { status, approved_by: actor, decision_at: nowISO(), remarks: String(p.remarks || row.remarks || '').slice(0, 300) };
      if (status === 'RETURNED') patch.actual_return = nowISO();
      if (status === 'APPROVED') patch.actual_departure = nowISO();
      const { data, error } = await db.from('outing_requests').update(patch).eq('request_id', row.request_id).select().single();
      if (error) return out({ ok: false, message: error.message });
      await audit(actor, 'WARDEN_REQUEST_' + status, String(row.request_id), { student: s.register_no });
      background(enqueueAndMirror('outing_requests', String(data.request_id), 'outingUpdateMirror', { action: 'outingUpdateMirror', row: data }));
      return out({ ok: true, status });
    }

    /* ================= HOSTEL REQUESTS: student portal + monitoring by warden / principal / others ================= */
    const viewerKey = session.r === 'student' ? 's:' + session.b : session.u ? 'u:' + session.u : `r:${session.r}:${session.s || 'ALL'}`;
    const positioned = session.r === 'official' && (session.sp === 'HOD' || session.sp === 'CLASS_INCHARGE');
    const myLevel = session.r === 'admin' || session.r === 'principal' ? 3 : positioned ? (session.sp === 'HOD' ? 2 : 1) : 0;
    const viewer: Viewer = session.r === 'student' ? { audience: 'STUDENT', barcode: session.b } : { audience: 'STAFF', scope, hostelOnly: session.r === 'warden', uid: session.u, positioned };
    const likeEsc = (v: unknown) => String(v || '').trim().replace(/[%_\\]/g, '\\$&');
    /* what each login may see: warden = hostel requests only; HOD / class incharge = their own department (and year) college requests only */
    const visible = (q: any) => {
      if (session.r === 'warden') q = q.eq('permission_scope', 'HOSTEL').eq('student_type', 'HOSTEL');
      else if (positioned) { q = q.eq('permission_scope', 'COLLEGE').ilike('department', likeEsc(session.dp)); if (session.sp === 'CLASS_INCHARGE') q = q.ilike('year', likeEsc(session.yr)); }
      return q;
    };
    /* the buttons this login may press on a request (single source of truth for the page and for hostelDecide) */
    const actorOn = (r: any, staff: any[], chain: boolean): { key: string; label: string; cls: string }[] => {
      const A = (key: string, label: string, cls = '') => ({ key, label, cls });
      if ((r.permission_scope || 'HOSTEL') === 'HOSTEL') {
        if (!canDecide || positioned || !inScope(scope, r.grp) || (session.r === 'warden' && r.student_type === 'DAY_SCHOLAR')) return [];
        return r.status === 'PENDING' ? [A('APPROVED', 'Approve', 'grn'), A('REJECTED', 'Reject', 'red')] : r.status === 'APPROVED' ? [A('CANCELLED', 'Cancel', 'alt')] : r.status === 'OUT' ? [A('COMPLETED', 'Mark returned', 'alt')] : [];
      }
      if (!myLevel) return [];
      if (positioned && !(nrm(r.department) === nrm(session.dp) && (myLevel === 2 || nrm(r.year) === nrm(session.yr)))) return [];
      if (r.status === 'APPROVED') return [A('CANCELLED', 'Cancel', 'alt')];
      if (r.status !== 'PENDING') return [];
      const L = LEVELS.indexOf(r.stage) + 1 || 3;
      if (!(session.r === 'admin' || (chain ? myLevel === L : myLevel >= L))) return [];
      if (myLevel === 3) return [A('APPROVED', 'Approve', 'grn'), A('REJECTED', 'Reject', 'red')];
      const nx = LEVEL_NAME[LEVELS[nextLevel(staff, myLevel, r) - 1]];
      const fwd = A('FORWARD', chain ? `Approve & send to ${nx}` : `Send to ${nx}`, chain ? 'grn' : '');
      return chain ? [fwd, A('REJECTED', 'Reject', 'red')] : [A('APPROVED', 'Approve (final)', 'grn'), fwd, A('REJECTED', 'Reject', 'red')];
    };
    const effType = () => (session.r === 'warden' ? 'HOSTEL' : ['HOSTEL', 'DAY_SCHOLAR'].includes(String(p.studentType)) ? String(p.studentType) : 'ALL');
    const effGroup = () => (scope !== 'ALL' ? scope : ['BOYS', 'GIRLS'].includes(String(p.group)) ? String(p.group) : 'ALL');
    const reqView = (x: any) => ({
      id: x.id, scope: x.permission_scope || 'HOSTEL', stage: x.stage || '', approvals: Array.isArray(x.approvals) ? x.approvals : [], studentType: x.student_type || 'HOSTEL', type: x.request_type, category: x.category || '', status: x.status, overdue: x.status === 'OUT' && new Date(x.to_at).getTime() < Date.now(),
      reg: x.register_no, name: x.student_name, grp: x.grp, dept: x.department, year: x.year, reason: x.reason || '', destination: x.destination || '',
      from: x.from_at, to: x.to_at, parentInformed: !!x.parent_informed, createdAt: x.created_at, decidedBy: x.decided_by || '', decidedRole: x.decided_role || '',
      decisionAt: x.decision_at, remarks: x.decision_remarks || '', actualOut: x.actual_out_at, actualIn: x.actual_in_at,
    });
    const staffReqView = (r: any, staff: any[], chain: boolean) => ({ ...reqView(r), actions: actorOn(r, staff, chain), route: (r.permission_scope || 'HOSTEL') === 'COLLEGE' ? routeOf(staff, r) : null });
    const studentReqView = (r: any, staff: any[]) => ({ ...reqView(r), route: (r.permission_scope || 'HOSTEL') === 'COLLEGE' ? routeOf(staff, r) : null });
    const pendingCount = async () => {
      let q = db.from('hostel_requests').select('id', { count: 'exact', head: true }).eq('status', 'PENDING');
      if (scope !== 'ALL') q = q.eq('grp', scope);
      q = visible(q);
      return (await q).count || 0;
    };

    /* ----- notifications (student and staff) ----- */
    if (action === 'notifCount') return out({ ok: true, unread: await unreadCount(viewerKey, viewer), pending: session.r === 'student' ? 0 : await pendingCount() });
    if (action === 'notifList') {
      const seen = await seenAtOf(viewerKey);
      const { data, error } = await notifFilter(db.from('hostel_notifications').select('id,created_at,kind,title,body,request_id'), viewer).order('created_at', { ascending: false }).limit(40);
      if (error) return out({ ok: false, message: error.message + ' (Run supabase/migrations/202612170001_hostel_requests.sql first.)' });
      const items = (data || []).map((x: any) => ({ ...x, unread: new Date(x.created_at) > new Date(seen) }));
      return out({ ok: true, items, unread: items.filter((x: any) => x.unread).length });
    }
    if (action === 'notifSeen') {
      await db.from('notification_seen').upsert({ viewer_key: viewerKey, seen_at: nowISO() }, { onConflict: 'viewer_key' });
      return out({ ok: true });
    }
    if (action === 'pushSubscribe') {
      const sub = p.subscription || {};
      if (!/^https:\/\//.test(String(sub.endpoint || '')) || !sub.keys?.p256dh || !sub.keys?.auth) return out({ ok: false, message: 'Invalid push subscription.' }, 400);
      const { error } = await db.from('push_subscriptions').upsert({
        endpoint: String(sub.endpoint), p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth), viewer_key: viewerKey,
        user_id: session.u || null, positioned, audience: viewer.audience, role: session.r, scope: viewer.audience === 'STAFF' ? scope : 'ALL', barcode_id: viewer.audience === 'STUDENT' ? session.b : null,
      }, { onConflict: 'endpoint' });
      return out(error ? { ok: false, message: error.message } : { ok: true });
    }
    if (action === 'pushUnsubscribe') {
      await db.from('push_subscriptions').delete().eq('endpoint', String(p.endpoint || '')).eq('viewer_key', viewerKey);
      return out({ ok: true });
    }

    /* ----- student portal ----- */
    if (session.r === 'student') {
      const s = await studentFor(String(session.b));
      if (!s) return out({ ok: false, code: 'AUTH', message: 'Student record not found.' }, 401);
      if (action === 'studentMe') {
        const { data } = await db.from('hostel_requests').select('*').eq('barcode_id', s.barcode_id).in('status', ['PENDING', 'APPROVED', 'OUT']).order('from_at').limit(20);
        const staff = await getStaff();
        return out({ ok: true, student: { name: s.student_name, reg: s.register_no, dept: s.department, year: s.year, hostel: s.hostel_status, group: groupOf(s.gender), type: isHostel(s.hostel_status) ? 'HOSTEL' : 'DAY_SCHOLAR' }, active: (data || []).map((x: any) => studentReqView(x, staff)), route: routeOf(staff, { department: s.department, year: s.year }), chain: await getChain(), unread: await unreadCount(viewerKey, viewer) });
      }
      if (action === 'studentRequests') {
        const { data, error } = await db.from('hostel_requests').select('*').eq('barcode_id', s.barcode_id).order('created_at', { ascending: false }).limit(100);
        const staff = await getStaff();
        return out(error ? { ok: false, message: error.message } : { ok: true, requests: (data || []).map((x: any) => studentReqView(x, staff)) });
      }
      if (action === 'studentApply') {
        const stype = isHostel(s.hostel_status) ? 'HOSTEL' : 'DAY_SCHOLAR';
        const pscope = stype === 'DAY_SCHOLAR' ? 'COLLEGE' : String(p.scope || 'HOSTEL').toUpperCase();
        if (!['HOSTEL', 'COLLEGE'].includes(pscope)) return out({ ok: false, message: 'Choose Hostel permission or College permission.' });
        const type = String(p.type || '').toUpperCase();
        if (!['LEAVE', 'PERMISSION', 'OUTING'].includes(type)) return out({ ok: false, message: 'Choose Leave, Permission or Outing.' });
        if (type === 'OUTING' && pscope !== 'HOSTEL') return out({ ok: false, message: 'Outing is only for hostel permission. Use Leave or Permission.' });
        const reason = String(p.reason || '').trim().slice(0, 300), destination = String(p.destination || '').trim().slice(0, 120), category = String(p.category || '').trim().slice(0, 40);
        const from = Date.parse(String(p.from || '')), to = Date.parse(String(p.to || ''));
        if (reason.length < 5) return out({ ok: false, message: 'Please write the reason (at least 5 characters).' });
        if (pscope === 'HOSTEL' && type !== 'PERMISSION' && !destination) return out({ ok: false, message: 'Please enter the destination.' });
        if (!from || !to) return out({ ok: false, message: 'Please choose the from and to date/time.' });
        if (from < Date.now() - 15 * 60000) return out({ ok: false, message: 'The start time is already over. Choose a time from now onwards.' });
        if (to <= from) return out({ ok: false, message: 'The return time must be after the start time.' });
        if (from > Date.now() + 90 * 86400000) return out({ ok: false, message: 'You can apply only up to 90 days ahead.' });
        const hours = (to - from) / 3600000;
        if (type === 'OUTING' && (istDate(new Date(from)) !== istDate(new Date(to)))) return out({ ok: false, message: 'An outing must start and end on the same day. Use Leave for more than one day.' });
        if (type === 'PERMISSION' && hours > 24) return out({ ok: false, message: 'Permission can be for 24 hours at most. Use Leave for longer.' });
        if (type === 'LEAVE' && hours > 30 * 24) return out({ ok: false, message: 'Leave can be for 30 days at most.' });
        const { data: open0 } = await db.from('hostel_requests').select('id,status,from_at,to_at,permission_scope').eq('barcode_id', s.barcode_id).in('status', ['PENDING', 'APPROVED', 'OUT']);
        const open = (open0 || []).filter((x: any) => (x.permission_scope || 'HOSTEL') === pscope);
        if (open.filter((x: any) => x.status === 'PENDING').length >= 5) return out({ ok: false, message: 'You already have 5 requests waiting. Wait for a decision or cancel one.' });
        if (open.some((x: any) => Date.parse(x.from_at) < to && Date.parse(x.to_at) > from)) return out({ ok: false, message: 'You already have a request for this time. Cancel it first if you want to change it.' });
        const staff = await getStaff();
        const lvl = pscope === 'COLLEGE' ? firstLevel(staff, s) : 0;
        const row = {
          id: 'HR-' + crypto.randomUUID().slice(0, 8).toUpperCase(), barcode_id: s.barcode_id, register_no: s.register_no, student_name: s.student_name, gender: s.gender, grp: groupOf(s.gender),
          department: s.department, year: s.year, student_type: stype, permission_scope: pscope, stage: pscope === 'HOSTEL' ? 'WARDEN' : LEVELS[lvl - 1], approvals: [],
          request_type: type, category, reason, destination, from_at: new Date(from).toISOString(), to_at: new Date(to).toISOString(), parent_informed: !!p.parentInformed,
        };
        const { data, error } = await db.from('hostel_requests').insert(row).select().single();
        if (error) return out({ ok: false, message: error.message + ' (Run supabase/migrations/202612200001_college_permissions.sql first.)' });
        await audit('student:' + s.register_no, 'HOSTEL_REQUEST_CREATED', row.id, { type, scope: pscope });
        const when = `${shortDT(row.from_at)} to ${shortDT(row.to_at)}`;
        let warn = '';
        if (pscope === 'HOSTEL') background(notifyStaff(row.grp, 'NEW_REQUEST', `New ${TYPE_LABEL[type]} request`, `${s.student_name} (${s.register_no}) · ${when}`, row.id, stype));
        else {
          const ids = staffAt(staff, lvl, row).map((u: any) => u.id);
          if (!ids.length) warn = 'No approver is assigned for your department yet. Please contact the office.';
          background(notifyUsers(ids, row, 'NEW_REQUEST', `New ${TYPE_LABEL[type]} request (college)`, `${s.student_name} (${s.register_no}) · ${s.department} ${s.year} · ${when}`));
        }
        return out({ ok: true, warn, request: studentReqView(data, staff) });
      }
      if (action === 'studentCancel') {
        const { data: r } = await db.from('hostel_requests').select('*').eq('id', String(p.requestId || '')).eq('barcode_id', s.barcode_id).maybeSingle();
        if (!r) return out({ ok: false, message: 'Request not found.' });
        if (!['PENDING', 'APPROVED'].includes(r.status)) return out({ ok: false, message: `This request is already ${r.status}, so it cannot be cancelled.` });
        await db.from('hostel_requests').update({ status: 'CANCELLED', stage: null, updated_at: nowISO(), decided_by: 'Student', decided_role: 'student', decision_at: nowISO() }).eq('id', r.id);
        await audit('student:' + s.register_no, 'HOSTEL_REQUEST_CANCELLED', r.id, {});
        if (r.status === 'APPROVED') {
          const msg = `${s.student_name} cancelled an approved ${TYPE_LABEL[r.request_type]} request.`;
          if ((r.permission_scope || 'HOSTEL') === 'HOSTEL') background(notifyStaff(r.grp, 'CANCELLED', 'Request cancelled by student', msg, r.id, r.student_type));
          else { const staff = await getStaff(); background(notifyUsers([1, 2].flatMap((l) => staffAt(staff, l, r)).map((u: any) => u.id), r, 'CANCELLED', 'Request cancelled by student', msg)); }
        }
        return out({ ok: true });
      }
      if (action === 'studentChangePassword') {
        const { data: a } = await db.from('student_accounts').select('*').eq('barcode_id', s.barcode_id).maybeSingle();
        const np = String(p.newPassword || '');
        if (!a || !(await verifyPassword(String(p.oldPassword || ''), a.password_hash))) return out({ ok: false, message: 'Current password is wrong.' }, 400);
        if (np.length < 6 || np.length > 100) return out({ ok: false, message: 'New password must be at least 6 characters.' }, 400);
        const v = (a.token_version || 1) + 1;
        await db.from('student_accounts').update({ password_hash: await hashPassword(np), token_version: v }).eq('barcode_id', s.barcode_id);
        const sess: Session = { r: 'student', n: s.student_name, e: Date.now() + 14 * 86400000, b: s.barcode_id, v };
        return out({ ok: true, token: await issueToken(sess, tokenSecret), expiresAt: sess.e });
      }
    }

    /* ----- monitoring: warden, principal, other authorities, admin ----- */
    if (action === 'hostelOverview') {
      const g = effGroup(), staff = await getStaff(), chain = await getChain();
      let q = db.from('hostel_requests').select('id,status,stage,request_type,to_at,permission_scope,student_type,grp,department,year').in('status', ['PENDING', 'APPROVED', 'OUT']).limit(5000);
      if (g !== 'ALL') q = q.eq('grp', g);
      if (effType() !== 'ALL') q = q.eq('student_type', effType());
      if (['HOSTEL', 'COLLEGE'].includes(String(p.permScope))) q = q.eq('permission_scope', String(p.permScope));
      const { data, error } = await visible(q); if (error) return out({ ok: false, message: error.message + ' (Run supabase/migrations/202612200001_college_permissions.sql first.)' });
      const rows = data || [], now = Date.now();
      const studs = positioned ? [] : (await hostelStudents()).filter((x: any) => g === 'ALL' || groupOf(x.gender) === g);
      return out({
        ok: true, canDecide, positioned, position: session.sp || '', chain, hostelStudents: studs.length,
        pending: rows.filter((x: any) => x.status === 'PENDING').length,
        mine: rows.filter((x: any) => x.status === 'PENDING' && actorOn(x, staff, chain).some((a) => a.key === 'APPROVED' || a.key === 'FORWARD')).length,
        approved: rows.filter((x: any) => x.status === 'APPROVED' && new Date(x.to_at).getTime() >= now).length,
        out: rows.filter((x: any) => x.status === 'OUT').length,
        onLeave: rows.filter((x: any) => x.status === 'OUT' && x.request_type === 'LEAVE').length,
        overdue: rows.filter((x: any) => x.status === 'OUT' && new Date(x.to_at).getTime() < now).length,
      });
    }
    if (action === 'hostelRequests') {
      const g = effGroup(), st = String(p.status || ''), ty = String(p.type || '').toUpperCase(), staff = await getStaff(), chain = await getChain();
      let q = db.from('hostel_requests').select('*').order('created_at', { ascending: false }).limit(1000);
      if (g !== 'ALL') q = q.eq('grp', g);
      if (effType() !== 'ALL') q = q.eq('student_type', effType());
      if (['HOSTEL', 'COLLEGE'].includes(String(p.permScope))) q = q.eq('permission_scope', String(p.permScope));
      if (p.dept) q = q.eq('department', String(p.dept));
      if (p.year) q = q.eq('year', String(p.year));
      if (['LEAVE', 'PERMISSION', 'OUTING'].includes(ty)) q = q.eq('request_type', ty);
      if (st === 'OVERDUE') q = q.eq('status', 'OUT').lt('to_at', nowISO());
      else if (st === 'MINE') q = q.eq('status', 'PENDING');
      else if (st) q = q.eq('status', st);
      if (DATE_RE.test(String(p.fromDate || ''))) q = q.gte('to_at', `${p.fromDate}T00:00:00+05:30`);
      if (DATE_RE.test(String(p.toDate || ''))) q = q.lt('from_at', new Date(Date.parse(`${p.toDate}T00:00:00+05:30`) + 86400000).toISOString());
      const term = String(p.q || '').replace(/[%,()*]/g, ' ').trim();
      if (term) q = q.or(`student_name.ilike.%${term}%,register_no.ilike.%${term}%`);
      const { data, error } = await visible(q);
      if (error) return out({ ok: false, message: error.message + ' (Run supabase/migrations/202612200001_college_permissions.sql first.)' });
      let rows = (data || []).map((r: any) => staffReqView(r, staff, chain));
      if (st === 'MINE') rows = rows.filter((r: any) => r.actions.some((a: any) => a.key === 'APPROVED' || a.key === 'FORWARD'));
      return out({ ok: true, canDecide, chain, positioned, position: session.sp || '', requests: rows });
    }
    if (action === 'hostelMovements') {
      if (positioned) return out({ ok: true, day: indiaDay(), outNow: [], events: [] });
      const day = DATE_RE.test(String(p.date || '')) ? String(p.date) : indiaDay(), g = effGroup();
      const logs = (await fetchAll(() => db.from('gate_logs').select('id,timestamp,barcode_id,register_no,student_name,gender,department,year,direction,gate,scanned_by,method').eq('scan_day', day).ilike('hostel_status', '%hostel%').order('timestamp', { ascending: false }).order('id'), 20000))
        .filter((x: any) => g === 'ALL' || groupOf(x.gender) === g);
      const outNow = new Map<string, any>();
      if (day === indiaDay()) {
        let q = db.from('hostel_requests').select('*').eq('status', 'OUT'); if (g !== 'ALL') q = q.eq('grp', g);
        ((await q).data || []).forEach((r: any) => outNow.set(r.barcode_id, { reg: r.register_no, name: r.student_name, grp: r.grp, dept: r.department, year: r.year, since: r.actual_out_at, type: r.request_type, to: r.to_at, overdue: new Date(r.to_at).getTime() < Date.now(), reason: r.reason, destination: r.destination, id: r.id }));
        const seen = new Set<string>();
        logs.forEach((x: any) => { if (seen.has(x.barcode_id)) return; seen.add(x.barcode_id); if (x.direction === 'OUT' && !outNow.has(x.barcode_id)) outNow.set(x.barcode_id, { reg: x.register_no, name: x.student_name, grp: groupOf(x.gender), dept: x.department, year: x.year, since: x.timestamp, type: '', to: null, overdue: false, reason: '', destination: '' }); });
      }
      return out({ ok: true, day, outNow: [...outNow.values()], events: logs.map((x: any) => ({ time: istTime(x.timestamp), reg: x.register_no, name: x.student_name, grp: groupOf(x.gender), dept: x.department, year: x.year, direction: x.direction, gate: x.gate, by: x.scanned_by })) });
    }
    if (action === 'hostelDecide') {
      const status = String(p.status || ''), remarks = String(p.remarks || '').trim().slice(0, 300);
      if (!['APPROVED', 'REJECTED', 'FORWARD', 'CANCELLED', 'COMPLETED'].includes(status)) return out({ ok: false, message: 'Invalid decision.' });
      const { data: r } = await db.from('hostel_requests').select('*').eq('id', String(p.requestId || '')).maybeSingle();
      if (!r) return out({ ok: false, message: 'Request not found.' });
      const staff = await getStaff(), chain = await getChain();
      if (!actorOn(r, staff, chain).some((a) => a.key === status)) return out({ ok: false, message: 'You cannot do this on this request. It may already be decided, or it is waiting for another level, or it is not for your department / hostel.' }, 403);
      if (status === 'REJECTED' && remarks.length < 3) return out({ ok: false, message: 'Please write a short reason for rejecting.' });
      const now = nowISO(), college = (r.permission_scope || 'HOSTEL') === 'COLLEGE';
      const lvlKey = college ? (LEVELS[myLevel - 1] || 'PRINCIPAL') : session.r.toUpperCase();
      const trail = (act: string) => [...(Array.isArray(r.approvals) ? r.approvals : []), { level: lvlKey, by: actor, role: session.r, at: now, action: act, remarks }];
      const T = TYPE_LABEL[r.request_type], when = `${shortDT(r.from_at)} to ${shortDT(r.to_at)}`;
      if (status === 'FORWARD') {
        const nl = nextLevel(staff, myLevel, r), ids = staffAt(staff, nl, r).map((u: any) => u.id);
        const { error } = await db.from('hostel_requests').update({ stage: LEVELS[nl - 1], approvals: trail('FORWARDED'), updated_at: now }).eq('id', r.id).eq('status', 'PENDING');
        if (error) return out({ ok: false, message: error.message });
        await audit(actor, 'HOSTEL_REQUEST_FORWARD', r.id, { student: r.register_no, to: LEVELS[nl - 1] });
        background(notifyUsers(ids, r, 'NEW_REQUEST', `${T} request for approval`, `${r.student_name} (${r.register_no}) · ${r.department} ${r.year} · ${when}. Approved by ${actor}${remarks ? ': ' + remarks : ''}.`));
        background(notifyStudent(r.barcode_id, 'FORWARD', `⏩ ${T} request moved forward`, `${LEVEL_NAME[lvlKey] || lvlKey} ${actor} approved. Now waiting for ${LEVEL_NAME[LEVELS[nl - 1]]}.`, r.id));
        return out({ ok: true, status: 'FORWARD' });
      }
      const patch: any = { status, stage: null, decided_by: actor, decided_role: session.r, decision_at: now, decision_remarks: remarks || r.decision_remarks || null, updated_at: now };
      if (status === 'APPROVED' || status === 'REJECTED') patch.approvals = trail(status);
      if (status === 'COMPLETED') patch.actual_in_at = now;
      const { error } = await db.from('hostel_requests').update(patch).eq('id', r.id);
      if (error) return out({ ok: false, message: error.message });
      await audit(actor, 'HOSTEL_REQUEST_' + status, r.id, { student: r.register_no, type: r.request_type });
      const msg: Record<string, [string, string]> = {
        APPROVED: [`✅ ${T} approved`, `${when}. Approved by ${actor}${college ? ' (' + (LEVEL_NAME[lvlKey] || lvlKey) + ')' : ''}.${remarks ? ' Note: ' + remarks : ''}`],
        REJECTED: [`❌ ${T} rejected`, `${when}. Rejected by ${actor}. Reason: ${remarks}`],
        CANCELLED: [`${T} cancelled`, `${when}. Cancelled by ${actor}.${remarks ? ' Note: ' + remarks : ''}`],
        COMPLETED: [`${T} closed`, `Marked as returned by ${actor}.`],
      };
      background(notifyStudent(r.barcode_id, status, msg[status][0], msg[status][1], r.id));
      return out({ ok: true, status });
    }
    if (action === 'hostelSetStudentPassword') {
      if (!['admin', 'warden', 'principal'].includes(session.r)) return out({ ok: false, message: 'Only the warden, principal or admin can set a student login.' }, 403);
      const s = await studentFor(String(p.register || '')); const pw = String(p.password || '');
      if (!s) return out({ ok: false, message: 'Student not found.' });
      if (session.r === 'warden' && !isHostel(s.hostel_status)) return out({ ok: false, message: 'Wardens can set logins for hostel students only.' }, 403);
      if (!inScope(scope, s.gender)) return out({ ok: false, message: 'This student is not in your hostel.' }, 403);
      if (pw.length < 6 || pw.length > 100) return out({ ok: false, message: 'Password must be at least 6 characters.' });
      const { data: a } = await db.from('student_accounts').select('token_version').eq('barcode_id', s.barcode_id).maybeSingle();
      const { error } = await db.from('student_accounts').upsert({ barcode_id: s.barcode_id, register_no: s.register_no, password_hash: await hashPassword(pw), token_version: (a?.token_version || 0) + 1, failed_count: 0, locked_until: null }, { onConflict: 'barcode_id' });
      if (error) return out({ ok: false, message: error.message });
      await audit(actor, 'STUDENT_LOGIN_SET', s.barcode_id, { student: s.register_no });
      return out({ ok: true, name: s.student_name });
    }

    if (action === 'getApproval') return out({ ok: true, chainEnabled: await getChain() });
    if (action === 'saveApproval') {
      const { error } = await db.from('system_settings').upsert({ key: 'approval', value: { chainEnabled: !!p.chainEnabled } });
      if (error) return out({ ok: false, message: error.message });
      await audit(actor, 'APPROVAL_SETTING', 'chain', { chainEnabled: !!p.chainEnabled });
      return out({ ok: true });
    }
    if (action === 'listDeptYears') {
      const rows = await fetchAll(() => db.from('students').select('barcode_id,department,year').order('barcode_id'), 30000);
      const d = new Set<string>(), y = new Set<string>();
      rows.forEach((x: any) => { if (x.department) d.add(String(x.department).trim()); if (x.year) y.add(String(x.year).trim()); });
      return out({ ok: true, depts: [...d].sort(), years: [...y].sort() });
    }

    /* ================= LIBRARY: reader / borrow / return ================= */
    const libWrite = session.r === 'librarian' || session.r === 'admin';
    const libHint = ' (Run supabase/migrations/202612190001_library.sql in the Supabase SQL Editor first.)';
    const libDayStart = () => new Date(indiaDay() + 'T00:00:00+05:30').toISOString();
    const stuType = (s: any) => (isHostel(s.hostel_status) ? 'HOSTEL' : 'DAY_SCHOLAR');
    const loanView = (x: any) => {
      const end = x.returned_at ? new Date(x.returned_at).getTime() : Date.now();
      return { id: x.id, reg: x.register_no, name: x.student_name, dept: x.department, year: x.year, studentType: x.student_type, title: x.book_title, accession: x.accession_no || '', borrowedAt: x.borrowed_at, dueAt: x.due_at, returnedAt: x.returned_at, status: x.status, daysLate: Math.max(0, Math.ceil((end - new Date(x.due_at).getTime()) / 86400000)), fine: Number(x.fine_amount || 0), remarks: x.remarks || '', issuedBy: x.issued_by || '', receivedBy: x.received_by || '' };
    };
    const visitView = (x: any) => ({ id: x.id, reg: x.register_no, name: x.student_name, dept: x.department, year: x.year, studentType: x.student_type, activity: x.activity, purpose: x.purpose || '', section: x.section || '', entryAt: x.entry_at, exitAt: x.exit_at, books: x.books_count || 0, by: x.recorded_by || '' });

    if (action === 'libLookup') {
      const s = await studentFor(code);
      if (!s) return out({ ok: true, found: false, message: 'Student not found.' });
      const [loans, inside] = await Promise.all([
        db.from('library_loans').select('*').eq('barcode_id', s.barcode_id).eq('status', 'BORROWED').order('borrowed_at'),
        db.from('library_visits').select('id,entry_at,purpose,section').eq('barcode_id', s.barcode_id).eq('activity', 'READ').is('exit_at', null).gte('entry_at', libDayStart()).order('entry_at', { ascending: false }).limit(1),
      ]);
      if (loans.error) return out({ ok: false, message: loans.error.message + libHint });
      return out({ ok: true, found: true, student: { barcode: s.barcode_id, reg: s.register_no, name: s.student_name, dept: s.department, year: s.year, gender: s.gender, type: stuType(s), hostel: s.hostel_status, inst: s.institution, status: s.card_status }, loans: (loans.data || []).map(loanView), inside: inside.data?.[0] || null });
    }
    if (action === 'libVisit') {
      if (!libWrite) return out({ ok: false, message: 'Only the librarian or admin can record library activity.' }, 403);
      const act = String(p.activity || '').toUpperCase();
      if (!['READ', 'BORROW', 'RETURN'].includes(act)) return out({ ok: false, message: 'Choose Reader, Borrow or Return.' });
      const s = await studentFor(code);
      if (!s) return out({ ok: false, message: 'Student not found.' });
      if (String(s.card_status || 'ACTIVE').toUpperCase() !== 'ACTIVE') return out({ ok: false, message: 'Inactive card. Contact the administrator.' });
      const purpose = String(p.purpose || '').trim().slice(0, 60), section = String(p.section || '').trim().slice(0, 40), now = nowISO(), vid = 'LV-' + crypto.randomUUID().slice(0, 8).toUpperCase();
      const base = { barcode_id: s.barcode_id, register_no: s.register_no, student_name: s.student_name, gender: s.gender, department: s.department, year: s.year, student_type: stuType(s) };
      let booksCount = 0, summary = '';
      if (act === 'READ') {
        const { data: open } = await db.from('library_visits').select('id').eq('barcode_id', s.barcode_id).eq('activity', 'READ').is('exit_at', null).gte('entry_at', libDayStart()).limit(1);
        if (open?.length) return out({ ok: false, message: 'This student is already inside the library. Check out first.' });
        summary = 'Reader entry recorded.';
      } else if (act === 'BORROW') {
        const books = (Array.isArray(p.books) ? p.books : []).map((b: any) => ({ title: String(b.title || '').trim().slice(0, 150), acc: String(b.accession || '').trim().slice(0, 40) })).filter((b: any) => b.title);
        if (!books.length) return out({ ok: false, message: 'Enter at least one book title.' });
        if (books.length > 5) return out({ ok: false, message: 'You can issue at most 5 books at a time.' });
        if (books.some((b: any) => b.title.length < 2)) return out({ ok: false, message: 'Book title is too short.' });
        const due = String(p.dueDate || '');
        if (!DATE_RE.test(due) || due < indiaDay() || due > istDate(new Date(Date.now() + 120 * 86400000))) return out({ ok: false, message: 'Choose a due date from today up to 120 days ahead.' });
        const { error } = await db.from('library_loans').insert(books.map((b: any) => ({ ...base, visit_id: vid, book_title: b.title, accession_no: b.acc || null, borrowed_at: now, due_at: `${due}T23:59:59+05:30`, issued_by: actor })));
        if (error) return out({ ok: false, message: error.message + libHint });
        booksCount = books.length; summary = `${booksCount} book(s) issued. Due ${due}.`;
        background(notifyStudent(s.barcode_id, 'LIB_BORROW', '📕 Library book issued', `${books.map((b: any) => b.title).join(', ')} · due ${due}`, vid));
      } else {
        const ids = (Array.isArray(p.loanIds) ? p.loanIds : []).map(String).slice(0, 20);
        if (!ids.length) return out({ ok: false, message: 'Select the books being returned.' });
        const rate = Math.min(100, Math.max(0, Number(p.finePerDay || 0))) || 0;
        const { data: loans, error } = await db.from('library_loans').select('*').eq('barcode_id', s.barcode_id).eq('status', 'BORROWED').in('id', ids);
        if (error) return out({ ok: false, message: error.message + libHint });
        if (!loans?.length) return out({ ok: false, message: 'Those books are not marked as borrowed by this student.' });
        let fine = 0;
        for (const l of loans) {
          const late = Math.max(0, Math.ceil((Date.now() - new Date(l.due_at).getTime()) / 86400000)), f = late * rate; fine += f;
          await db.from('library_loans').update({ status: 'RETURNED', returned_at: now, fine_amount: f, received_by: actor, remarks: String(p.remarks || '').trim().slice(0, 200) || null, return_visit_id: vid }).eq('id', l.id).eq('status', 'BORROWED');
        }
        booksCount = loans.length; summary = `${booksCount} book(s) returned.${fine ? ' Fine: ₹' + fine : ''}`;
        background(notifyStudent(s.barcode_id, 'LIB_RETURN', '🔁 Library book returned', `${loans.map((l: any) => l.book_title).join(', ')}${fine ? ' · fine ₹' + fine : ''}`, vid));
      }
      const { error: ve } = await db.from('library_visits').insert({ id: vid, ...base, activity: act, purpose, section, entry_at: now, exit_at: act === 'READ' ? null : now, books_count: booksCount, recorded_by: actor });
      if (ve) return out({ ok: false, message: ve.message + libHint });
      await audit(actor, 'LIBRARY_' + act, s.barcode_id, { student: s.register_no, books: booksCount });
      return out({ ok: true, message: summary, visitId: vid });
    }
    if (action === 'libCheckout') {
      if (!libWrite) return out({ ok: false, message: 'Only the librarian or admin can record library activity.' }, 403);
      const { data, error } = await db.from('library_visits').update({ exit_at: nowISO() }).eq('id', String(p.visitId || '')).is('exit_at', null).select('id').maybeSingle();
      return out(error ? { ok: false, message: error.message } : data ? { ok: true } : { ok: false, message: 'Already checked out.' });
    }
    if (action === 'libOverview') {
      const ds = libDayStart();
      const cnt = async (q: any) => (await q).count || 0;
      const head = () => db.from('library_visits').select('id', { count: 'exact', head: true }).gte('entry_at', ds);
      const [readers, borrows, returns, insideRes, out_, overdue] = await Promise.all([
        cnt(head().eq('activity', 'READ')), cnt(head().eq('activity', 'BORROW')), cnt(head().eq('activity', 'RETURN')),
        db.from('library_visits').select('*').eq('activity', 'READ').is('exit_at', null).gte('entry_at', ds).order('entry_at', { ascending: false }).limit(200),
        cnt(db.from('library_loans').select('id', { count: 'exact', head: true }).eq('status', 'BORROWED')),
        cnt(db.from('library_loans').select('id', { count: 'exact', head: true }).eq('status', 'BORROWED').lt('due_at', nowISO())),
      ]);
      if (insideRes.error) return out({ ok: false, message: insideRes.error.message + libHint });
      return out({ ok: true, readersToday: readers, borrowedToday: borrows, returnedToday: returns, booksOut: out_, overdue, inside: (insideRes.data || []).map(visitView) });
    }
    if (action === 'libVisits') {
      let q = db.from('library_visits').select('*').order('entry_at', { ascending: false }).limit(1000);
      const f = (k: string) => String(p[k] || '');
      if (['READ', 'BORROW', 'RETURN'].includes(f('activity'))) q = q.eq('activity', f('activity'));
      if (['HOSTEL', 'DAY_SCHOLAR'].includes(f('studentType'))) q = q.eq('student_type', f('studentType'));
      if (f('dept')) q = q.eq('department', f('dept')); if (f('year')) q = q.eq('year', f('year'));
      if (DATE_RE.test(f('fromDate'))) q = q.gte('entry_at', `${f('fromDate')}T00:00:00+05:30`);
      if (DATE_RE.test(f('toDate'))) q = q.lt('entry_at', new Date(Date.parse(`${f('toDate')}T00:00:00+05:30`) + 86400000).toISOString());
      const term = f('q').replace(/[%,()*]/g, ' ').trim(); if (term) q = q.or(`student_name.ilike.%${term}%,register_no.ilike.%${term}%`);
      const { data, error } = await q;
      return out(error ? { ok: false, message: error.message + libHint } : { ok: true, visits: (data || []).map(visitView) });
    }
    if (action === 'libLoans') {
      let q = db.from('library_loans').select('*').order('borrowed_at', { ascending: false }).limit(1000);
      const f = (k: string) => String(p[k] || ''), st = f('status');
      if (st === 'OUT') q = q.eq('status', 'BORROWED'); else if (st === 'OVERDUE') q = q.eq('status', 'BORROWED').lt('due_at', nowISO()); else if (st === 'RETURNED') q = q.eq('status', 'RETURNED');
      if (['HOSTEL', 'DAY_SCHOLAR'].includes(f('studentType'))) q = q.eq('student_type', f('studentType'));
      if (f('dept')) q = q.eq('department', f('dept')); if (f('year')) q = q.eq('year', f('year'));
      if (DATE_RE.test(f('fromDate'))) q = q.gte('borrowed_at', `${f('fromDate')}T00:00:00+05:30`);
      if (DATE_RE.test(f('toDate'))) q = q.lt('borrowed_at', new Date(Date.parse(`${f('toDate')}T00:00:00+05:30`) + 86400000).toISOString());
      const term = f('q').replace(/[%,()*]/g, ' ').trim(); if (term) q = q.or(`student_name.ilike.%${term}%,register_no.ilike.%${term}%,book_title.ilike.%${term}%,accession_no.ilike.%${term}%`);
      const { data, error } = await q;
      return out(error ? { ok: false, message: error.message + libHint } : { ok: true, loans: (data || []).map(loanView) });
    }

    /* ================= USER ACCOUNTS + ACTIVITY LOG (admin only) ================= */
    const USER_RE = /^[a-z0-9._-]{3,30}$/;
    const userView = (x: any) => ({
      id: x.id, username: x.username, canDecide: !!x.can_decide, position: x.staff_position || '', dept: x.dept || '', year: x.year || '', displayName: x.display_name, role: x.role, scope: x.warden_scope || '', enabled: x.enabled,
      createdAt: x.created_at, createdBy: x.created_by || '', lastLoginAt: x.last_login_at,
      locked: !!(x.locked_until && new Date(x.locked_until).getTime() > Date.now()),
    });
    const pwProblem = (pw: string) => (pw.length < 8 ? 'Password must be at least 8 characters.' : pw.length > 100 ? 'Password is too long.' : '');
    const tableHint = ' (Run supabase/migrations/202612030001_users.sql in the Supabase SQL Editor first.)';

    if (action === 'listUsers') {
      const { data, error } = await db.from('app_users').select('*').order('username');
      if (error) return out({ ok: false, message: error.message + tableHint });
      return out({ ok: true, users: (data || []).map(userView), me: session.u || '' });
    }
    if (action === 'createUser') {
      const username = String(p.username || '').trim().toLowerCase();
      const displayName = String(p.displayName || '').trim().slice(0, 60);
      const role = String(p.role || '');
      const password = String(p.password || '');
      if (!USER_RE.test(username)) return out({ ok: false, message: 'Username must be 3 to 30 characters: small letters, numbers, dot, dash or underscore.' });
      if (!displayName) return out({ ok: false, message: 'Please enter the full name.' });
      if (!USER_ROLES.includes(role)) return out({ ok: false, message: 'Choose a valid role.' });
      const wScope = role === 'warden' ? String(p.scope || 'ALL') : null;
      if (role === 'warden' && !['ALL', 'BOYS', 'GIRLS'].includes(wScope!)) return out({ ok: false, message: 'Choose the hostel for the warden.' });
      const pwErr = pwProblem(password); if (pwErr) return out({ ok: false, message: pwErr });
      let sp: string | null = null, dp: string | null = null, yr: string | null = null;
      if (role === 'official') {
        sp = ['HOD', 'CLASS_INCHARGE', 'OTHER'].includes(String(p.position)) ? String(p.position) : 'OTHER';
        if (sp !== 'OTHER') { dp = String(p.dept || '').trim().slice(0, 80); if (!dp) return out({ ok: false, message: 'Choose the department.' }); }
        if (sp === 'CLASS_INCHARGE') { yr = String(p.year || '').trim().slice(0, 40); if (!yr) return out({ ok: false, message: 'Choose the year for the class incharge.' }); }
      }
      const { data, error } = await db.from('app_users').insert({ username, display_name: displayName, role, warden_scope: wScope, password_hash: await hashPassword(password), can_decide: role === 'official' ? !!p.canDecide : false, staff_position: sp, dept: dp, year: yr, created_by: actor }).select().single();
      if (error) return out({ ok: false, message: /duplicate|unique/i.test(error.message) ? 'This username already exists.' : error.message + tableHint });
      userCache = { at: 0, map: null };
      await audit(actor, 'USER_CREATED', username, { role, scope: wScope });
      return out({ ok: true, user: userView(data) });
    }
    if (action === 'updateUser') {
      const { data: u, error: e1 } = await db.from('app_users').select('*').eq('id', String(p.id || '')).maybeSingle();
      if (e1) return out({ ok: false, message: e1.message });
      if (!u) return out({ ok: false, message: 'User not found.' });
      const patch: any = { updated_at: nowISO() }; const changes: string[] = []; let bump = false;
      if (p.displayName !== undefined) { const dn = String(p.displayName).trim().slice(0, 60); if (!dn) return out({ ok: false, message: 'Full name cannot be empty.' }); if (dn !== u.display_name) { patch.display_name = dn; changes.push('name'); } }
      const newRole = p.role !== undefined ? String(p.role) : u.role;
      if (!USER_ROLES.includes(newRole)) return out({ ok: false, message: 'Choose a valid role.' });
      const newScope = newRole === 'warden' ? String(p.scope !== undefined ? p.scope : (u.warden_scope || 'ALL')) : null;
      if (newRole === 'warden' && !['ALL', 'BOYS', 'GIRLS'].includes(newScope!)) return out({ ok: false, message: 'Choose the hostel for the warden.' });
      if (newRole !== u.role || newScope !== (u.warden_scope || null)) { patch.role = newRole; patch.warden_scope = newScope; changes.push('role'); bump = true; }
      if (p.enabled !== undefined && !!p.enabled !== u.enabled) { patch.enabled = !!p.enabled; changes.push(p.enabled ? 'enabled' : 'disabled'); bump = true; }
      if (newRole === 'official' && p.canDecide !== undefined && !!p.canDecide !== !!u.can_decide) { patch.can_decide = !!p.canDecide; changes.push('approval right'); bump = true; }
      if (newRole === 'official') {
        const nsp = ['HOD', 'CLASS_INCHARGE', 'OTHER'].includes(String(p.position !== undefined ? p.position : u.staff_position)) ? String(p.position !== undefined ? p.position : u.staff_position) : 'OTHER';
        const ndp = nsp !== 'OTHER' ? String(p.dept !== undefined ? p.dept : (u.dept || '')).trim().slice(0, 80) : null;
        const nyr = nsp === 'CLASS_INCHARGE' ? String(p.year !== undefined ? p.year : (u.year || '')).trim().slice(0, 40) : null;
        if (nsp !== 'OTHER' && !ndp) return out({ ok: false, message: 'Choose the department.' });
        if (nsp === 'CLASS_INCHARGE' && !nyr) return out({ ok: false, message: 'Choose the year for the class incharge.' });
        if (nsp !== (u.staff_position || 'OTHER') || (ndp || null) !== (u.dept || null) || (nyr || null) !== (u.year || null)) { patch.staff_position = nsp; patch.dept = ndp; patch.year = nyr; changes.push('position'); bump = true; }
      } else if (u.staff_position || u.dept || u.year) { patch.staff_position = null; patch.dept = null; patch.year = null; }
      if (u.id === session.u && ((patch.enabled === false) || (patch.role && patch.role !== 'admin'))) return out({ ok: false, message: 'You cannot disable or demote your own account.' });
      if (p.password) { const pw = String(p.password); const pwErr = pwProblem(pw); if (pwErr) return out({ ok: false, message: pwErr }); patch.password_hash = await hashPassword(pw); patch.failed_count = 0; patch.locked_until = null; changes.push('password reset'); bump = true; }
      if (p.unlock) { patch.failed_count = 0; patch.locked_until = null; changes.push('unlocked'); }
      if (bump) patch.token_version = (u.token_version || 1) + 1;
      if (!changes.length) return out({ ok: true, user: userView(u), message: 'No changes.' });
      const { data, error } = await db.from('app_users').update(patch).eq('id', u.id).select().single();
      if (error) return out({ ok: false, message: error.message });
      userCache = { at: 0, map: null };
      await audit(actor, 'USER_UPDATED', u.username, { changes });
      return out({ ok: true, user: userView(data) });
    }
    if (action === 'deleteUser') {
      const { data: u } = await db.from('app_users').select('id,username').eq('id', String(p.id || '')).maybeSingle();
      if (!u) return out({ ok: false, message: 'User not found.' });
      if (u.id === session.u) return out({ ok: false, message: 'You cannot delete your own account.' });
      const { error } = await db.from('app_users').delete().eq('id', u.id);
      if (error) return out({ ok: false, message: error.message });
      userCache = { at: 0, map: null };
      await audit(actor, 'USER_DELETED', u.username, {});
      return out({ ok: true });
    }
    if (action === 'listAudit') {
      const f = p.filters || {};
      const rows = await fetchAll(() => {
        let q = db.from('system_audit').select('audit_id,timestamp,actor_id,action,target_id,details').order('timestamp', { ascending: false }).order('audit_id');
        if (DATE_RE.test(f.fromDate || '')) q = q.gte('timestamp', `${f.fromDate}T00:00:00+05:30`);
        if (DATE_RE.test(f.toDate || '')) q = q.lt('timestamp', new Date(Date.parse(`${f.toDate}T00:00:00+05:30`) + 86400000).toISOString());
        if (f.actor) q = q.ilike('actor_id', '%' + String(f.actor).replace(/[%,()]/g, ' ') + '%');
        if (f.action) q = q.ilike('action', '%' + String(f.action).replace(/[%,()]/g, ' ') + '%');
        return q;
      }, 5000);
      return out({ ok: true, total: rows.length, logs: rows.map((x) => ({ id: x.audit_id, date: istDate(x.timestamp), time: istTime(x.timestamp), actor: x.actor_id || '', action: x.action || '', target: x.target_id || '', details: x.details && Object.keys(x.details).length ? JSON.stringify(x.details) : '' })) });
    }

    /* ================= REPORTS ================= */
    if (action === 'generateDailyReport' || action === 'generateMonthlyReport') {
      const daily = action === 'generateDailyReport';
      let build: () => any; let period: string;
      if (daily) {
        const d = String(p.date || '');
        if (!DATE_RE.test(d)) return out({ ok: false, message: 'Provide date as YYYY-MM-DD.' });
        period = d;
        build = () => db.from('gate_logs').select('*').eq('scan_day', d).order('timestamp').order('id');
      } else {
        const m = String(p.month || '');
        if (!/^\d{4}-\d{2}$/.test(m)) return out({ ok: false, message: 'Provide month as YYYY-MM.' });
        const [y, mo] = m.split('-').map(Number);
        const next = new Date(Date.UTC(y, mo, 1)); const nextDay = `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-01`;
        period = m;
        build = () => db.from('gate_logs').select('*').gte('scan_day', `${m}-01`).lt('scan_day', nextDay).order('timestamp').order('id');
      }
      const logs = (await fetchAll(build)).map(withIST);
      const cols = ['date', 'time', 'register_no', 'student_name', 'gender', 'department', 'year', 'hostel_status', 'institution', 'direction', 'gate', 'scanned_by', 'method', 'activity', 'reason', 'remarks', 'books_taken', 'books_returned', 'barcode_id'];
      const ins = (a: any[]) => a.filter((x) => x.direction === 'IN').length;
      const outs = (a: any[]) => a.filter((x) => x.direction === 'OUT').length;
      const uniq = (a: any[]) => new Set(a.map((x) => x.barcode_id)).size;
      const summary: [string, number][] = [['Total scans', logs.length], ['IN', ins(logs)], ['OUT', outs(logs)], ['Unique students', uniq(logs)], ['Manual entries', logs.filter((x) => x.method === 'MANUAL').length]];
      const tables: { title: string; headers: string[]; rows: unknown[][] }[] = [];
      if (daily) {
        const byDept = countBy(logs, (x) => x.department || '-');
        tables.push({ title: 'Department-wise summary', headers: ['department', 'in', 'out', 'unique_students'], rows: [...byDept].sort().map(([k, a]) => [k, ins(a), outs(a), uniq(a)]) });
      } else {
        const byDay = countBy(logs, (x) => x.date);
        tables.push({ title: 'Day-wise summary', headers: ['date', 'total_scans', 'in', 'out', 'unique_students'], rows: [...byDay].sort().map(([k, a]) => [k, a.length, ins(a), outs(a), uniq(a)]) });
        const byStu = countBy(logs, (x) => x.barcode_id);
        tables.push({ title: 'Student-wise summary', headers: ['register_no', 'student_name', 'department', 'year', 'days_present', 'in', 'out'], rows: [...byStu.values()].map((a) => [a[0].register_no, a[0].student_name, a[0].department, a[0].year, new Set(a.map((x) => x.date)).size, ins(a), outs(a)]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))) });
      }
      tables.unshift({ title: 'Gate logs', headers: cols, rows: logs.map((x) => cols.map((k) => x[k] ?? '')) });
      return out({ ok: true, title: daily ? 'Daily Gate Report' : 'Monthly Gate Report', period, generatedAt: new Date().toLocaleString('en-IN', { timeZone: TZ }), summary, tables });
    }


    /* ================= STAFF DASHBOARD + ATTENDANCE (admin, principal, HOD, class incharge, other authorities) ================= */
    if (DASH_ACTIONS.has(action) && action !== 'whoami') {
      if (!['admin', 'principal', 'official'].includes(session.r)) return out({ ok: false, code: 'FORBIDDEN', message: 'Staff dashboard login required.' }, 403);
      const LATE_FROM = 8 * 60 + 30, WINDOW_END = 15 * 60;          // 8:30 AM .. 3:00 PM: first IN after 8:30 = late
      const bandOf = (n: number) => (n >= 8 ? 'RED' : n >= 5 ? 'ORANGE' : n >= 4 ? 'YELLOW' : 'NONE');   // 1-3 nothing, 4 yellow, 5-7 orange, 8+ red
      const hm = (v: unknown) => { const t = istTime(v); return Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)); };
      const dayNum = (d: string) => Math.floor(Date.parse(d + 'T00:00:00Z') / 86400000);
      const addDays = (d: string, n: number) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
      const today = indiaDay();
      const str = (k: string, n = 80) => String(p[k] ?? p.filters?.[k] ?? '').trim().slice(0, n);
      let fromD = str('fromDate', 10), toD = str('toDate', 10);
      if (!DATE_RE.test(toD)) toD = today;
      if (!DATE_RE.test(fromD)) fromD = toD.slice(0, 8) + '01';
      if (fromD > toD) fromD = toD;
      if (dayNum(toD) - dayNum(fromD) > 92) fromD = addDays(toD, -92);
      const flt = (q: any, kind: 'student' | 'log' | 'mark') => {
        const dep = str('dept'), yr = str('year'), inst = str('institution'), host = str('hostel');
        if (dep) q = q.eq('department', dep);
        if (yr) q = q.eq('year', yr);
        if (inst) q = q.eq('institution', inst);
        if (host && kind === 'student') q = q.eq('hostel_status', host);
        else if (host && kind === 'log') q = q.ilike('hostel_status', host);
        return q;
      };
      const istStart = (d: string) => `${d}T00:00:00+05:30`, istEnd = (d: string) => `${addDays(d, 1)}T00:00:00+05:30`;
      const LEAVE_OK = ['APPROVED', 'OUT', 'COMPLETED'];
      const leaveSpan = (r: any) => ({ from: istDate(r.from_at), to: istDate(r.to_at) });
      const leaveDays = (r: any) => { const sp = leaveSpan(r); return dayNum(sp.to) - dayNum(sp.from) + 1; };
      const LONG_LEAVE = 2;                                            // more than 2 days in a row

      if (action === 'dashMeta') {
        const rows = await fetchAll(() => db.from('students').select('department,year,institution,hostel_status,barcode_id').order('barcode_id'), 20000);
        const uniq = (k: string) => [...new Set(rows.map((r: any) => String(r[k] || '').trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        return out({
          ok: true, departments: uniq('department'), years: uniq('year'), institutions: uniq('institution'), hostels: uniq('hostel_status'),
          me: { role: session.r, name: session.n, position: session.sp || '', dept: session.dp || '', year: session.yr || '', canMark: session.r === 'admin' || (session.r === 'official' && (session.sp === 'HOD' || session.sp === 'CLASS_INCHARGE')) },
          rules: { lateAfter: '08:30', windowEnd: '15:00', yellow: 4, orange: 5, red: 8, longLeaveDays: LONG_LEAVE },
          today,
        });
      }

      /* one pass that builds the student list with late count, attendance and leave flags */
      const buildRoster = async (focusDay: string, period: number | null) => {
        const term = str('q').replace(/[%,()*]/g, ' ').trim();
        const students = await fetchAll(() => {
          let q = flt(db.from('students').select('barcode_id,register_no,student_name,gender,department,year,institution,hostel_status,card_status').order('register_no').order('barcode_id'), 'student');
          if (term) q = q.or(`student_name.ilike.%${term}%,register_no.ilike.%${term}%,barcode_id.ilike.%${term}%`);
          return q;
        }, 3000);
        const ids = new Set(students.map((s: any) => s.barcode_id));
        const inSet = (x: any) => ids.has(x.barcode_id);
        const [rangeIn, focusLogs, marks, leaves, reps] = await Promise.all([
          fetchAll(() => flt(db.from('gate_logs').select('barcode_id,timestamp,scan_day,direction').eq('direction', 'IN').gte('scan_day', fromD).lte('scan_day', toD).order('timestamp').order('id'), 'log'), 60000),
          fetchAll(() => flt(db.from('gate_logs').select('barcode_id,timestamp,direction,gate').eq('scan_day', focusDay).order('timestamp').order('id'), 'log'), 20000),
          fetchAll(() => flt(db.from('attendance_marks').select('barcode_id,att_date,period,status').gte('att_date', fromD).lte('att_date', toD).order('att_date').order('id'), 'mark'), 60000),
          fetchAll(() => db.from('hostel_requests').select('id,barcode_id,request_type,status,from_at,to_at,reason').eq('request_type', 'LEAVE').in('status', LEAVE_OK).lt('from_at', istEnd(toD)).gt('to_at', istStart(fromD)).order('from_at').order('id'), 20000),
          fetchAll(() => flt(db.from('student_reports').select('barcode_id,category,suspended_from,suspended_to').order('created_at').order('id'), 'mark'), 20000).catch(() => []),
        ]);
        /* late: first IN of each day, after 8:30 and not after 3:00 PM */
        const firstIn = new Map<string, any>();
        rangeIn.filter(inSet).forEach((x: any) => { const k = x.barcode_id + '|' + x.scan_day; if (!firstIn.has(k)) firstIn.set(k, x); });
        const lateBy = new Map<string, string[]>();
        firstIn.forEach((x, k) => { const m = hm(x.timestamp); if (m > LATE_FROM && m <= WINDOW_END) { (lateBy.get(x.barcode_id) || lateBy.set(x.barcode_id, []).get(x.barcode_id)!).push(x.scan_day); } });
        const focusBy = countBy(focusLogs.filter(inSet), (x: any) => x.barcode_id);
        const marksBy = countBy(marks.filter(inSet), (x: any) => x.barcode_id);
        const leaveBy = countBy(leaves.filter(inSet), (x: any) => x.barcode_id);
        const repBy = countBy(reps.filter(inSet), (x: any) => x.barcode_id);
        return students.map((s: any) => {
          const myLogs = focusBy.get(s.barcode_id) || [];
          const fin = myLogs.find((x: any) => x.direction === 'IN'), last = myLogs[myLogs.length - 1];
          const lateDates = (lateBy.get(s.barcode_id) || []).sort();
          const mm = marksBy.get(s.barcode_id) || [];
          const pres = mm.filter((x: any) => x.status === 'P').length, od = mm.filter((x: any) => x.status === 'OD').length, abs = mm.filter((x: any) => x.status === 'A').length;
          /* absent run: consecutive marked days with no P / OD */
          const dayState = new Map<string, boolean>();
          mm.forEach((x: any) => dayState.set(x.att_date, (dayState.get(x.att_date) || false) || x.status !== 'A'));
          let run = 0, best = 0; [...dayState.keys()].sort().forEach((d) => { if (!dayState.get(d)) { run++; best = Math.max(best, run); } else run = 0; });
          const myLeaves = leaveBy.get(s.barcode_id) || [];
          const longL = myLeaves.filter((r: any) => leaveDays(r) > LONG_LEAVE).sort((a: any, b: any) => leaveDays(b) - leaveDays(a))[0];
          const onLeave = myLeaves.find((r: any) => { const sp = leaveSpan(r); return sp.from <= focusDay && focusDay <= sp.to; });
          const mark = period ? mm.find((x: any) => x.att_date === focusDay && x.period === period) : null;
          const myReps = repBy.get(s.barcode_id) || [];
          const suspNow = myReps.some((r: any) => r.category === 'SUSPENDED' && r.suspended_from && r.suspended_from <= focusDay && (!r.suspended_to || r.suspended_to >= focusDay));
          const flags: string[] = [];
          if (longL) flags.push(`Leave ${leaveDays(longL)} days (${leaveSpan(longL).from} to ${leaveSpan(longL).to})`);
          if (best > LONG_LEAVE) flags.push(`Absent ${best} days in a row`);
          return {
            barcode: s.barcode_id, reg: s.register_no, name: s.student_name, gender: s.gender, dept: s.department, year: s.year, institution: s.institution, hostel: s.hostel_status, card: s.card_status,
            day: { firstIn: fin ? istTime(fin.timestamp).slice(0, 5) : '', lateToday: !!fin && hm(fin.timestamp) > LATE_FROM && hm(fin.timestamp) <= WINDOW_END, last: last ? { dir: last.direction, time: istTime(last.timestamp).slice(0, 5) } : null },
            late: { count: lateDates.length, band: bandOf(lateDates.length) },
            att: { present: pres, od, absent: abs, total: mm.length, pct: mm.length ? Math.round(((pres + od) / mm.length) * 1000) / 10 : null },
            leaveToday: onLeave ? { from: leaveSpan(onLeave).from, to: leaveSpan(onLeave).to, reason: onLeave.reason || '' } : null,
            rep: { count: myReps.length, suspended: suspNow }, longLeave: flags.length > 0, flags, mark: mark ? mark.status : '',
          };
        });
      };
      const summarize = (rows: any[]) => ({
        total: rows.length, cameToday: rows.filter((r) => r.day.firstIn).length, lateToday: rows.filter((r) => r.day.lateToday).length,
        yellow: rows.filter((r) => r.late.band === 'YELLOW').length, orange: rows.filter((r) => r.late.band === 'ORANGE').length, red: rows.filter((r) => r.late.band === 'RED').length,
        longLeave: rows.filter((r) => r.longLeave).length, onLeaveToday: rows.filter((r) => r.leaveToday).length,
      });

      if (action === 'dashStudents') {
        const focus = DATE_RE.test(str('day', 10)) ? str('day', 10) : today;
        const rows = await buildRoster(focus, null);
        return out({ ok: true, from: fromD, to: toD, day: focus, summary: summarize(rows), students: rows, truncated: rows.length >= 3000 });
      }

      if (action === 'attClass') {
        const day = DATE_RE.test(str('date', 10)) ? str('date', 10) : today;
        const period = Math.min(10, Math.max(1, Number(p.period || 1) | 0));
        if (!str('dept') || !str('year')) return out({ ok: false, message: 'Choose department and year first.' });
        const rows = await buildRoster(day, period);
        const { data: who } = await db.from('attendance_marks').select('marked_by_name,marked_at').eq('att_date', day).eq('period', period).in('barcode_id', rows.slice(0, 200).map((r: any) => r.barcode)).order('marked_at', { ascending: false }).limit(1);
        return out({ ok: true, date: day, period, from: fromD, to: toD, summary: summarize(rows), students: rows, lastMarkedBy: who?.[0] ? { name: who[0].marked_by_name, at: who[0].marked_at } : null });
      }

      if (action === 'attSave') {
        const canMark = session.r === 'admin' || (session.r === 'official' && (session.sp === 'HOD' || session.sp === 'CLASS_INCHARGE'));
        if (!canMark) return out({ ok: false, code: 'FORBIDDEN', message: 'Only the admin, HOD or class incharge can mark attendance.' }, 403);
        const day = String(p.date || ''); const period = Math.min(10, Math.max(1, Number(p.period || 1) | 0));
        if (!DATE_RE.test(day) || day > today) return out({ ok: false, message: 'Choose today or an earlier date.' });
        if (session.r !== 'admin' && dayNum(today) - dayNum(day) > 7) return out({ ok: false, message: 'You can change attendance only for the last 7 days. Ask the admin for older dates.' });
        const list = (Array.isArray(p.marks) ? p.marks : []).slice(0, 300).map((m: any) => ({ b: String(m.barcode || '').trim(), st: String(m.status || '').toUpperCase() })).filter((m: any) => m.b && ['P', 'A', 'OD', ''].includes(m.st));
        if (!list.length) return out({ ok: false, message: 'Nothing to save.' });
        const stu = await studentsByBarcode(list.map((m: any) => m.b));
        const now = nowISO(); const who = session.un || session.n;
        const rowsUp = list.filter((m: any) => m.st && stu.has(m.b)).map((m: any) => { const s = stu.get(m.b); return { att_date: day, period, barcode_id: m.b, register_no: s.register_no, student_name: s.student_name, department: s.department, year: s.year, institution: s.institution, status: m.st, marked_by: who, marked_by_name: session.n, marked_at: now, updated_at: now }; });
        const clear = list.filter((m: any) => !m.st && stu.has(m.b)).map((m: any) => m.b);
        if (rowsUp.length) { const { error } = await db.from('attendance_marks').upsert(rowsUp, { onConflict: 'barcode_id,att_date,period' }); if (error) return out({ ok: false, message: error.message + ' (Run supabase/migrations/202612210001_staff_dashboard.sql first.)' }); }
        if (clear.length) await db.from('attendance_marks').delete().eq('att_date', day).eq('period', period).in('barcode_id', clear);
        await audit(session.n, 'ATTENDANCE_MARKED', day, { period, saved: rowsUp.length, cleared: clear.length, present: rowsUp.filter((r: any) => r.status === 'P').length, absent: rowsUp.filter((r: any) => r.status === 'A').length });
        return out({ ok: true, saved: rowsUp.length, cleared: clear.length });
      }


      /* ---------- student reports (not groomed / suspended / other) with a photo on Google Drive ---------- */
      const REP_CATS = ['NOT_GROOMED', 'SUSPENDED', 'OTHER'];
      const driveCall = async (payload: Record<string, unknown>) => {
        const u = Deno.env.get('GOOGLE_DRIVE_WEBAPP_URL'), t = Deno.env.get('GOOGLE_DRIVE_TOKEN');
        if (!u || !t) throw new Error('Google Drive is not connected yet. Set GOOGLE_DRIVE_WEBAPP_URL and GOOGLE_DRIVE_TOKEN (see google-apps-script/drive-photos.gs).');
        const res = await fetch(u, { method: 'POST', redirect: 'follow', headers: { 'content-type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...payload, token: t }), signal: AbortSignal.timeout(25000) });
        const txt = await res.text(); let j: any; try { j = JSON.parse(txt); } catch { j = { ok: false, error: txt.slice(0, 200) }; }
        if (!res.ok || j.ok === false) throw new Error(j.error || `Drive HTTP ${res.status}`);
        return j;
      };
      const repView = (r: any) => ({ id: r.id, at: r.created_at, barcode: r.barcode_id, reg: r.register_no, name: r.student_name, dept: r.department, year: r.year, institution: r.institution, category: r.category, otherReason: r.other_reason || '', notes: r.notes || '', suspendedFrom: r.suspended_from || '', suspendedTo: r.suspended_to || '', hasPhoto: !!r.photo_file_id, by: r.reported_by_name || r.reported_by || '', role: r.reported_role || '' });

      if (action === 'repCreate') {
        const s = await studentFor(String(p.barcode || '')); if (!s) return out({ ok: false, message: 'Student not found.' });
        const cat = String(p.category || '').toUpperCase(); if (!REP_CATS.includes(cat)) return out({ ok: false, message: 'Choose a reason.' });
        const other = String(p.otherReason || '').trim().slice(0, 200), notes = String(p.notes || '').trim().slice(0, 1000);
        if (cat === 'OTHER' && !other) return out({ ok: false, message: 'Write the reason for "Other".' });
        let sf: string | null = null, st: string | null = null;
        if (cat === 'SUSPENDED') {
          sf = DATE_RE.test(String(p.suspendedFrom || '')) ? String(p.suspendedFrom) : today; st = DATE_RE.test(String(p.suspendedTo || '')) ? String(p.suspendedTo) : null;
          if (st && st < sf) return out({ ok: false, message: 'Suspension end date is before the start date.' });
        }
        const id = 'RP-' + crypto.randomUUID().slice(0, 8).toUpperCase();
        let fileId: string | null = null, fileUrl: string | null = null;
        const photo = String(p.photo || '');
        if (photo) {
          const m = photo.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/);
          if (!m) return out({ ok: false, message: 'The photo must be a JPEG, PNG or WebP image.' });
          if (m[2].length > 3_500_000) return out({ ok: false, message: 'The photo is too large. Take it again.' });
          try { const d = await driveCall({ action: 'savePhoto', folder: `${s.register_no} - ${s.student_name}`, name: `${id}.${m[1].split('/')[1].replace('jpeg', 'jpg')}`, mime: m[1], data: m[2] }); fileId = d.fileId; fileUrl = d.url || null; }
          catch (e) { return out({ ok: false, message: 'Photo upload failed: ' + String((e as Error).message || e) + ' Nothing was saved; try again.' }); }
        }
        const row = { id, barcode_id: s.barcode_id, register_no: s.register_no, student_name: s.student_name, department: s.department, year: s.year, institution: s.institution, category: cat, other_reason: cat === 'OTHER' ? other : null, notes: notes || null, suspended_from: sf, suspended_to: st, photo_file_id: fileId, photo_url: fileUrl, reported_by: session.un || session.n, reported_by_name: session.n, reported_role: session.sp || session.r };
        const { error } = await db.from('student_reports').insert(row);
        if (error) return out({ ok: false, message: error.message + ' (Run supabase/migrations/202612210001_staff_dashboard.sql first.)' });
        await audit(session.n, 'STUDENT_REPORT', s.barcode_id, { id, category: cat, photo: !!fileId });
        return out({ ok: true, id });
      }
      if (action === 'repList') {
        let rows: any[];
        try {
          rows = await fetchAll(() => {
            let q = db.from('student_reports').select('*').order('created_at', { ascending: false }).order('id');
            if (p.barcode) q = q.eq('barcode_id', String(p.barcode));
            else q = flt(q, 'mark');
            const c = str('category').toUpperCase(); if (REP_CATS.includes(c)) q = q.eq('category', c);
            if (DATE_RE.test(str('fromDate', 10)) && !p.barcode) q = q.gte('created_at', istStart(fromD));
            if (DATE_RE.test(str('toDate', 10)) && !p.barcode) q = q.lt('created_at', istEnd(toD));
            const term = str('q').replace(/[%,()*]/g, ' ').trim(); if (term) q = q.or(`student_name.ilike.%${term}%,register_no.ilike.%${term}%`);
            return q;
          }, 2000);
        } catch (e) { return out({ ok: false, message: String((e as Error).message || e) + ' (Run supabase/migrations/202612210001_staff_dashboard.sql first.)' }); }
        return out({ ok: true, reports: rows.map(repView) });
      }
      if (action === 'repPhoto') {
        const { data: r } = await db.from('student_reports').select('photo_file_id').eq('id', String(p.id || '')).maybeSingle();
        if (!r?.photo_file_id) return out({ ok: false, message: 'No photo for this report.' });
        try { const d = await driveCall({ action: 'getPhoto', fileId: r.photo_file_id }); return out({ ok: true, photo: `data:${d.mime || 'image/jpeg'};base64,${d.data}` }); }
        catch (e) { return out({ ok: false, message: 'Could not load the photo from Google Drive: ' + String((e as Error).message || e) }); }
      }

      if (action === 'dashFind') {   // instant lookup by barcode / register number for the Instant report screen
        const s = await studentFor(String(p.code || '')); if (!s) return out({ ok: false, found: false, message: 'Student not found.' });
        let n = 0; try { n = (await db.from('student_reports').select('id', { count: 'exact', head: true }).eq('barcode_id', s.barcode_id)).count || 0; } catch (_) { /* table missing */ }
        return out({ ok: true, student: studentView(s), reports: n });
      }
      if (action === 'dashStudentDetail') {
        const s = await studentFor(String(p.barcode || p.reg || '')); if (!s) return out({ ok: false, message: 'Student not found.' });
        const [logs, marks, reqs, reps] = await Promise.all([
          fetchAll(() => db.from('gate_logs').select('timestamp,scan_day,direction,gate,method,activity,reason').eq('barcode_id', s.barcode_id).gte('scan_day', fromD).lte('scan_day', toD).order('timestamp').order('id'), 20000),
          fetchAll(() => db.from('attendance_marks').select('att_date,period,status,marked_by_name').eq('barcode_id', s.barcode_id).gte('att_date', fromD).lte('att_date', toD).order('att_date').order('period'), 5000),
          fetchAll(() => db.from('hostel_requests').select('id,request_type,permission_scope,status,from_at,to_at,reason,decided_by').eq('barcode_id', s.barcode_id).lt('from_at', istEnd(toD)).gt('to_at', istStart(fromD)).order('from_at').order('id'), 2000),
          fetchAll(() => db.from('student_reports').select('*').eq('barcode_id', s.barcode_id).order('created_at', { ascending: false }).order('id'), 500).catch(() => []),
        ]);
        const days: any[] = []; let lates = 0, came = 0;
        for (let d = toD; d >= fromD; d = addDays(d, -1)) {
          const sc = logs.filter((x: any) => x.scan_day === d), fin = sc.find((x: any) => x.direction === 'IN'), lastOut = [...sc].reverse().find((x: any) => x.direction === 'OUT');
          const late = !!fin && hm(fin.timestamp) > LATE_FROM && hm(fin.timestamp) <= WINDOW_END; if (late) lates++; if (fin) came++;
          const mk = marks.filter((x: any) => x.att_date === d), lv = reqs.filter((r: any) => LEAVE_OK.includes(r.status) && leaveSpan(r).from <= d && d <= leaveSpan(r).to);
          if (!sc.length && !mk.length && !lv.length && new Date(d + 'T12:00:00Z').getUTCDay() === 0) continue;   // quiet Sundays hidden
          days.push({ date: d, weekday: new Date(d + 'T12:00:00Z').toLocaleDateString('en-IN', { weekday: 'short', timeZone: 'UTC' }), firstIn: fin ? istTime(fin.timestamp).slice(0, 5) : '', lastOut: lastOut ? istTime(lastOut.timestamp).slice(0, 5) : '', late,
            scans: sc.map((x: any) => ({ t: istTime(x.timestamp).slice(0, 5), dir: x.direction, gate: x.gate })), marks: mk.map((x: any) => ({ period: x.period, status: x.status })), leave: lv.map((r: any) => r.request_type + ' ' + leaveSpan(r).from + ' to ' + leaveSpan(r).to) });
        }
        const pres = marks.filter((x: any) => x.status === 'P').length, od = marks.filter((x: any) => x.status === 'OD').length;
        return out({ ok: true, reports: reps.map(repView), from: fromD, to: toD, student: { ...studentView(s), mobileMasked: mask(s.student_mobile), parentMasked: mask(s.parent_mobile) }, days,
          summary: { daysCame: came, lateCount: lates, band: bandOf(lates), attPct: marks.length ? Math.round(((pres + od) / marks.length) * 1000) / 10 : null, marked: marks.length, absent: marks.filter((x: any) => x.status === 'A').length },
          requests: reqs.map((r: any) => ({ id: r.id, type: r.request_type, scope: r.permission_scope, status: r.status, from: r.from_at, to: r.to_at, days: leaveDays(r), reason: r.reason || '', by: r.decided_by || '' })) });
      }
    }

    /* ================= ADMIN ONLY BELOW ================= */
    if (action === 'queryLogs') {
      const rows = await fetchAll(() => logFilters(db.from('gate_logs').select('*'), p.filters || {}).order('timestamp', { ascending: false }).order('id'), 20000);
      return out({ ok: true, logs: rows.map(withIST), total: rows.length });
    }
    if (action === 'getDashboard') {
      const today = indiaDay();
      const logs = await fetchAll(() => db.from('gate_logs').select('*').eq('scan_day', today).order('timestamp', { ascending: false }).order('id'), 20000);
      const latest = new Map<string, any>();
      logs.forEach((x) => { if (!latest.has(x.barcode_id)) latest.set(x.barcode_id, x); });
      const activeOutRaw = [...latest.values()].filter((x) => x.direction === 'OUT');
      const recentRaw = logs.slice(0, 30);
      const stu = await studentsByBarcode([...activeOutRaw, ...recentRaw].map((x) => x.barcode_id));
      const masks = (x: any) => { const s = stu.get(x.barcode_id) || {}; return { mobileMasked: mask(s.student_mobile), parentMasked: mask(s.parent_mobile) }; };
      const pending = (await db.from('sheets_sync_queue').select('id', { count: 'exact', head: true }).neq('status', 'DONE')).count || 0;
      return out({
        ok: true, today, pendingSheetsSync: pending,
        dashboard: {
          todayTotal: logs.length, todayIn: logs.filter((x) => x.direction === 'IN').length, todayOut: logs.filter((x) => x.direction === 'OUT').length,
          gatesToday: new Set(logs.map((x) => x.gate)).size,
          activeOut: activeOutRaw.map((x) => ({ name: x.student_name, registerNo: x.register_no, department: x.department, timestamp: x.timestamp, gate: x.gate, durationMinutes: Math.max(0, Math.round((Date.now() - new Date(x.timestamp).getTime()) / 60000)), barcode: x.barcode_id, ...masks(x) })),
          recentEvents: recentRaw.map((x) => ({ timestamp: x.timestamp, name: x.student_name, registerNo: x.register_no, direction: x.direction, gate: x.gate, method: x.method, activity: x.activity, barcode: x.barcode_id, ...masks(x) })),
        },
      });
    }
    if (action === 'searchStudents' || action === 'studentMaster') {
      const f = p.filters || {};
      const rows = await fetchAll(() => {
        let q = db.from('students').select('*').order('student_name').order('barcode_id');
        if (p.query) { const t = String(p.query).replace(/[%,()]/g, ' '); q = q.or(`student_name.ilike.%${t}%,register_no.ilike.%${t}%,barcode_id.ilike.%${t}%`); }
        if (f.department) q = q.eq('department', f.department);
        if (f.year) q = q.eq('year', f.year);
        if (f.hostel) q = q.eq('hostel_status', f.hostel);
        if (f.institution) q = q.eq('institution', f.institution);
        if (f.cardStatus) q = q.eq('card_status', f.cardStatus);
        return q;
      }, action === 'searchStudents' ? 50 : 5000);
      const masked = (r: any) => ({ ...r, student_mobile: mask(r.student_mobile), parent_mobile: mask(r.parent_mobile) });
      /* Staff see the full list but phone numbers stay masked; admin sees everything. */
      return out({ ok: true, students: action === 'searchStudents' ? rows.map(studentView) : (session.r === 'admin' ? rows : rows.map(masked)), total: rows.length });
    }
    if (action === 'createOuting') {
      const x = p.outing || {}; const s = await studentFor(x.barcode || code);
      if (!s) return out({ ok: false, message: 'Student not found.' });
      const row = { request_id: 'OUT-' + crypto.randomUUID().slice(0, 8), barcode_id: s.barcode_id, register_no: s.register_no, student_name: s.student_name, department: s.department, reason: x.reason || '', destination: x.destination || '', requested_departure: x.requestedDeparture || null, expected_return: x.expectedReturn || null, remarks: x.remarks || '', request_type: x.type || 'OUT', status: 'PENDING' };
      const { data, error } = await db.from('outing_requests').insert(row).select().single();
      if (error) return out({ ok: false, message: error.message });
      const sync = await enqueueAndMirror('outing_requests', row.request_id, 'outingMirror', { action: 'outingMirror', row: data });
      return out({ ok: true, outing: data, sheetsSynced: sync.synced });
    }
    if (action === 'listOutings') {
      const { data, error } = await db.from('outing_requests').select('*').order('created_at', { ascending: false }).limit(2000);
      if (error) return out({ ok: false, message: error.message });
      const stu = await studentsByBarcode((data || []).map((x: any) => x.barcode_id));
      return out({
        ok: true,
        outings: (data || []).map((x: any) => ({
          Request_ID: x.request_id, Request_Type: x.request_type, Barcode_ID: x.barcode_id, Register_No: x.register_no, Student_Name: x.student_name,
          Department: x.department, Reason: x.reason, Destination: x.destination, Requested_Departure: x.requested_departure, Expected_Return: x.expected_return,
          Status: x.status, Approved_By: x.approved_by, Decision_At: x.decision_at, Actual_Departure: x.actual_departure, Actual_Return: x.actual_return,
          Mobile_Masked: mask(stu.get(x.barcode_id)?.student_mobile), Parent_Masked: mask(stu.get(x.barcode_id)?.parent_mobile),
        })),
      });
    }
    if (action === 'updateOuting') {
      if (!['APPROVED', 'REJECTED', 'RETURNED', 'CANCELLED'].includes(String(p.status))) return out({ ok: false, message: 'Status must be APPROVED, REJECTED, RETURNED or CANCELLED.' });
      const patch: any = { status: p.status, approved_by: actor, decision_at: nowISO(), remarks: p.remarks || '' };
      if (p.status === 'RETURNED') patch.actual_return = nowISO();
      if (p.status === 'APPROVED') patch.actual_departure = nowISO();
      const { data, error } = await db.from('outing_requests').update(patch).eq('request_id', p.requestId).select().single();
      if (error) return out({ ok: false, message: error.message });
      await audit(actor, 'OUTING_' + p.status, String(p.requestId), {});
      const sync = await enqueueAndMirror('outing_requests', String(data.request_id), 'outingUpdateMirror', { action: 'outingUpdateMirror', row: data });
      return out({ ok: true, outing: data, sheetsSynced: sync.synced });
    }
    if (action === 'outingStatus') {
      const s = await studentFor(code); if (!s) return out({ ok: true, status: 'NONE' });
      const { data, error } = await db.from('outing_requests').select('*').eq('barcode_id', s.barcode_id).order('created_at', { ascending: false }).limit(1);
      if (error) throw error;
      const x = data?.[0];
      return out(x ? { ok: true, status: x.status, type: x.request_type, approver: x.approved_by } : { ok: true, status: 'NONE' });
    }
    if (action === 'getSettings') {
      const { data, error } = await db.from('system_settings').select('*').eq('key', 'warden').maybeSingle();
      if (error) throw error;
      return out({ ok: true, settings: data?.value || { wardenEnabled: false, wardenScope: 'OUT' } });
    }
    if (action === 'saveSettings') {
      const settings = p.settings || {};
      const { error } = await db.from('system_settings').upsert({ key: 'warden', value: settings });
      if (error) throw error;
      await audit(actor, 'SETTINGS_SAVED', 'warden', settings);
      await enqueueAndMirror('system_settings', 'warden', 'settingsMirror', { action: 'settingsMirror', settings });
      return out({ ok: true, settings });
    }
    if (action === 'listPermissions') {
      const { data, error } = await db.from('staff_permissions').select('*').order('name');
      if (error) throw error;
      return out({ ok: true, permissions: (data || []).map((x: any) => ({ Staff_ID: x.staff_id, Name: x.name, Email: x.email, Role: x.role, Allowed_Gates: x.allowed_gates, Enabled: x.enabled, Updated_At: x.updated_at })) });
    }
    if (action === 'savePermission') {
      const x = p.permission || {};
      const row = { staff_id: x.staffId, name: x.name, email: x.email, role: x.role, allowed_gates: x.allowedGates, enabled: x.enabled !== false, updated_at: nowISO() };
      const { data, error } = await db.from('staff_permissions').upsert(row).select().single();
      if (error) throw error;
      await enqueueAndMirror('staff_permissions', String(row.staff_id), 'permissionMirror', { action: 'permissionMirror', row: data });
      return out({ ok: true, permission: data });
    }
    if (action === 'saveFilteredReport') return out({ ok: true, message: 'Filtered report data is queried from Supabase; export it in the browser.' });

    if (action === 'retrySheetsSync') {
      const { data, error } = await db.from('sheets_sync_queue').select('*').neq('status', 'DONE').order('created_at').limit(100);
      if (error) throw error;
      let done = 0;
      for (const q of data || []) {
        try {
          await postMirror(q.payload);
          await db.from('sheets_sync_queue').update({ status: 'DONE', attempts: q.attempts + 1, last_error: null, updated_at: nowISO() }).eq('id', q.id);
          if (q.entity_type === 'gate_logs') await markLogs([q.entity_id], true, null);
          done++;
        } catch (e) {
          await db.from('sheets_sync_queue').update({ status: 'FAILED', attempts: q.attempts + 1, last_error: String(e), updated_at: nowISO() }).eq('id', q.id);
          if (String(e).includes('not configured')) break;
        }
      }
      return out({ ok: true, processed: done, checked: (data || []).length });
    }
    /* Push every gate log not yet in Google Sheets (first-time setup / catch-up). */
    if (action === 'backfillSheets') {
      const rows = await fetchAll(() => db.from('gate_logs').select('*').eq('sheets_synced', false).order('timestamp').order('id'), 5000);
      let sent = 0;
      try {
        for (let i = 0; i < rows.length; i += 100) {
          const chunk = rows.slice(i, i + 100);
          await postMirror({ action: 'bulkGateLogs', rows: chunk.map(withIST) });
          await markLogs(chunk.map((x) => x.id), true, null);
          sent += chunk.length;
        }
      } catch (e) { return out({ ok: false, sent, total: rows.length, message: String(e) }); }
      return out({ ok: true, sent, total: rows.length });
    }

    return out({ ok: false, message: `Action '${action}' not supported.` }, 400);
  } catch (e) {
    return out({ ok: false, message: String((e as Error)?.message || e) }, 500);
  }
});
