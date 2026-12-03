/**
 * TEC Gate Scanner -> Google Sheets mirror
 * ------------------------------------------------------------------
 * Supabase is the main database. Every scan is also pushed here:
 *
 *   Daily_Log        every detail of every scan (Date and Time in separate columns, IST)
 *   Gate_Log         ONLY gate movement: Date, Time, Register No, Name, IN/OUT, Gate
 *   Outing_Requests  hostel outing / warden permission requests
 *   Staff_Permissions, System_Settings
 *
 * SETUP: paste this file in Extensions > Apps Script, change MIRROR_TOKEN,
 * run setupSheets() once, then Deploy > New deployment > Web app
 * (Execute as: Me, Who has access: Anyone). Copy the /exec URL.
 */
const MIRROR_TOKEN = 'CHANGE_THIS_TO_A_LONG_RANDOM_TOKEN';
const TZ = 'Asia/Kolkata';

const SHEETS = {
  Daily_Log: ['Date', 'Time', 'Day', 'Register_No', 'Student_Name', 'Gender', 'Department', 'Year', 'Hostel_Status', 'Institution',
    'Direction', 'Gate', 'Scanned_By', 'Method', 'Activity', 'Reason', 'Remarks', 'Books_Taken', 'Books_Returned', 'Barcode_ID', 'Log_ID'],
  Gate_Log: ['Date', 'Time', 'Register_No', 'Student_Name', 'Department', 'Year', 'Direction', 'Gate', 'Log_ID'],
};
const TEXT_COLS = ['Register_No', 'Barcode_ID', 'Log_ID', 'Date', 'Time', 'Request_ID', 'Staff_ID'];

function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(25000);
    const p = JSON.parse((e.postData && e.postData.contents) || '{}');
    if (p.token !== MIRROR_TOKEN) return json({ ok: false, error: 'Unauthorized' });
    const ss = SpreadsheetApp.getActive();
    switch (p.action) {
      case 'scanMirror':
      case 'manualMirror': writeGateLog(ss, p.row); break;
      case 'bulkGateLogs': (p.rows || []).forEach(function (r) { writeGateLog(ss, r); }); break;
      case 'outingMirror':
      case 'outingUpdateMirror': upsert(ss, 'Outing_Requests', 'request_id', p.row); break;
      case 'permissionMirror': upsert(ss, 'Staff_Permissions', 'staff_id', p.row); break;
      case 'settingsMirror': upsert(ss, 'System_Settings', 'key', { key: 'warden', value: JSON.stringify(p.settings) }); break;
      default: return json({ ok: false, error: 'Unsupported mirror action' });
    }
    return json({ ok: true });
  } catch (err) {
    return json({ ok: false, error: String(err) });
  } finally {
    try { lock.releaseLock(); } catch (x) {}
  }
}

function doGet() { return json({ ok: true, service: 'TEC gate mirror' }); }

/** Same scan sent twice (retry) never creates a duplicate row: Log_ID is the key. */
function writeGateLog(ss, r) {
  const ts = new Date(r.timestamp);
  const date = r.date || Utilities.formatDate(ts, TZ, 'yyyy-MM-dd');
  const time = r.time || Utilities.formatDate(ts, TZ, 'HH:mm:ss');
  const day = Utilities.formatDate(ts, TZ, 'EEEE');
  const id = String(r.id);
  const v = function (k) { return r[k] === undefined || r[k] === null ? '' : r[k]; };
  putOnce(ss, 'Daily_Log', 'Log_ID', id, [date, time, day, v('register_no'), v('student_name'), v('gender'), v('department'), v('year'),
    v('hostel_status'), v('institution'), v('direction'), v('gate'), v('scanned_by'), v('method'), v('activity'), v('reason'), v('remarks'),
    v('books_taken'), v('books_returned'), v('barcode_id'), id]);
  putOnce(ss, 'Gate_Log', 'Log_ID', id, [date, time, v('register_no'), v('student_name'), v('department'), v('year'), v('direction'), v('gate'), id]);
}

function getSheet(ss, name) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  const want = SHEETS[name];
  if (want && sh.getLastRow() === 0) formatNewSheet(sh, want);
  return sh;
}

function formatNewSheet(sh, headers) {
  sh.appendRow(headers);
  sh.setFrozenRows(1);
  sh.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#7d0040').setFontColor('#ffffff');
  headers.forEach(function (h, i) { if (TEXT_COLS.indexOf(h) >= 0) sh.getRange(2, i + 1, sh.getMaxRows() - 1, 1).setNumberFormat('@'); });
}

function putOnce(ss, name, keyHeader, keyValue, rowValues) {
  const sh = getSheet(ss, name);
  const col = SHEETS[name].indexOf(keyHeader) + 1;
  if (sh.getLastRow() > 1) {
    const hit = sh.getRange(2, col, sh.getLastRow() - 1, 1).createTextFinder(keyValue).matchEntireCell(true).findNext();
    if (hit) return;
  }
  sh.appendRow(rowValues);
}

/** Generic upsert for the other tabs. Header names are matched case-insensitively with the Supabase column names. */
function upsert(ss, name, key, obj) {
  let sh = ss.getSheetByName(name);
  if (!sh) sh = ss.insertSheet(name);
  if (sh.getLastRow() === 0) { sh.appendRow(Object.keys(obj)); sh.setFrozenRows(1); }
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const lower = headers.map(function (h) { return String(h).toLowerCase(); });
  const col = lower.indexOf(key) + 1;
  if (col < 1) throw new Error('Sheet ' + name + ' has no "' + key + '" column');
  const row = lower.map(function (h) { const x = obj[h]; return x === undefined || x === null ? '' : (typeof x === 'object' ? JSON.stringify(x) : x); });
  let found = -1;
  if (sh.getLastRow() > 1) {
    const hit = sh.getRange(2, col, sh.getLastRow() - 1, 1).createTextFinder(String(obj[key])).matchEntireCell(true).findNext();
    if (hit) found = hit.getRow();
  }
  if (found < 0) sh.appendRow(row); else sh.getRange(found, 1, 1, row.length).setValues([row]);
}

/** Run once from the Apps Script editor to create the tabs with headers. */
function setupSheets() {
  const ss = SpreadsheetApp.getActive();
  Object.keys(SHEETS).forEach(function (n) { getSheet(ss, n); });
  ['Outing_Requests', 'Staff_Permissions', 'System_Settings'].forEach(function (n) { if (!ss.getSheetByName(n)) ss.insertSheet(n); });
}

function json(x) { return ContentService.createTextOutput(JSON.stringify(x)).setMimeType(ContentService.MimeType.JSON); }
