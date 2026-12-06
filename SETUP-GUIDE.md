# TEC Gate Scanner – Setup Guide (Supabase + Google Sheets + Login)

## 1. Architecture (how everything connects)

```
 Phone scanner (scan.html) ─┐
 Security desk (desk.html) ─┼─►  Supabase Edge Function  "tec-api"  ─►  Supabase Postgres  (MAIN database)
 Admin dashboard (admin)   ─┤        (checks password-login token)        students, gate_logs, outings ...
 Reports / Student master ─┘                    │
                                                └─►  Google Apps Script (web app)  ─►  Google Sheet (BACKUP / easy view)
                                                         Daily_Log  – every detail, Date & Time in separate columns
                                                         Gate_Log   – ONLY gate IN/OUT movement
```
* The browser only has the **anon/public key** (`supabase-config.js`). It can NOT read any table directly (RLS is on).
* All reads/writes go through `tec-api`, which uses the **service-role key** stored as a server secret.
* Every scan is saved in Supabase first. Then it is pushed to Google Sheets. If Sheets is down, the scan is still safe and
  is queued (`sheets_sync_queue`); use `retrySheetsSync` / `backfillSheets` later.
* Live monitoring = the admin dashboard polls `getDashboard` every 10 s (today's IN/OUT, students currently OUT, latest 30 events).

## 2. Supabase setup (one time)

1. Supabase → **SQL Editor** → run `supabase/migrations/202611260001_tec_schema.sql` (no new migration is needed for this update).
2. **Table Editor → students → Insert → Import CSV** → choose `supabase/students_import.csv`
   (864 students – identical to `College_Combined_Student_Barcode_Master (2).xlsx`, sheet *Combined_Students*). Check 864 rows after import.
3. Install Supabase CLI, then:
   ```bash
   supabase login
   supabase link --project-ref htrgjszxsfugjydhgmfu
   supabase functions deploy tec-api
   ```
4. **Edge Functions → Secrets** (Dashboard) or CLI. Choose your own passwords:
   ```bash
   supabase secrets set ADMIN_PASSWORD="choose-strong-admin-password"
   supabase secrets set STAFF_PASSWORD="choose-staff-password"
   supabase secrets set TOKEN_SECRET="any-long-random-text-40-characters-or-more"
   # after step 3 (Google Sheets):
   supabase secrets set GOOGLE_SHEETS_WEBAPP_URL="https://script.google.com/macros/s/XXXX/exec"
   supabase secrets set GOOGLE_SHEETS_TOKEN="same value as MIRROR_TOKEN in the .gs file"
   ```
   (`SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are already provided automatically to Edge Functions.)
5. `supabase-config.js` already contains your project URL and publishable key. Never put the service-role key in any `.js/.html` file.

## 3. Google Sheets setup

1. Create a new Google Sheet "TEC Gate Log" → **Extensions → Apps Script** → paste `google-sheets-mirror.gs`.
2. Change `MIRROR_TOKEN` to a long random text. Select function **setupSheets** → Run (allow permissions). Tabs are created.
3. **Deploy → New deployment → Web app** → Execute as: **Me**, Who has access: **Anyone** → copy the `/exec` URL → use in step 2.4.
4. Push old data once (the 12 test scans etc.): login as admin and run in browser console on admin page:
   `TEC_SUPABASE_API({action:'backfillSheets'}).then(console.log)`

| Sheet | Contains |
|---|---|
| **Daily_Log** | Date, Time, Day, Register No, Name, Gender, Dept, Year, Hostel/Day, Institution, IN/OUT, Gate, Scanned_By (staff name), Method, Activity, Reason, Remarks, Books, Barcode, Log_ID |
| **Gate_Log** | Only: Date, Time, Register No, Name, Dept, Year, IN/OUT, Gate |

Date = `yyyy-MM-dd`, Time = `HH:mm:ss`, both in Indian time (IST). A scan sent twice never creates a duplicate row (Log_ID is checked).

## 4. Login (admin + staff) – phone scanner included

Every page now opens with a **password screen** (works on the phone scanner too):

| Page | Who can open |
|---|---|
| `scan` (phone scanner), `desk` (security desk) | Staff or Admin |
| `admin`, `reports.html`, `students.html` | Admin only |

* "Your name" typed at login is saved in `Scanned_By` for every scan, so you can see which staff scanned.
* Login lasts 12 hours, then asks again. Logout button is at the top-right.
* Change a password: `supabase secrets set STAFF_PASSWORD=...` – old tokens stop working after you change `TOKEN_SECRET`.
* Staff cannot: open dashboard, student master, outing approval, permissions, warden switch. Phone-number views are written to `system_audit`.

## 5. Daily / monthly report download
`reports.html` (Admin) → choose date or month → **Download Excel** or **CSV**. Excel sheets:
Summary · Gate logs (Date & Time separate) · Department-wise (daily) / Day-wise + Student-wise (monthly).
Security desk also has a Daily/Monthly CSV download.

## 6. Deploy website
Push folder to GitHub → Vercel auto-deploys. Phone camera needs **HTTPS** (Vercel gives that).

## 7. Test checklist
1. Open `/scan` → password screen appears → login Staff → camera starts.
2. Scan one student → message "Saved…" → check Supabase `gate_logs` row → check Google Sheet `Daily_Log` & `Gate_Log` rows.
3. `/admin` → login Admin → Live Status shows the scan.
4. `/reports.html` → download today's Excel.
5. Try `/admin` with Staff password → must be refused.

---

## 8. Warden dashboard (hostel students only)

Page: `/warden.html` (home page card "Warden dashboard").

**Logins** (one password each, set as Supabase secrets):

| Login | Secret | Sees |
|---|---|---|
| Warden - All hostels | `WARDEN_PASSWORD` | Overall + Boys + Girls |
| Warden - Boys hostel | `WARDEN_BOYS_PASSWORD` | Boys hostel only |
| Warden - Girls hostel | `WARDEN_GIRLS_PASSWORD` | Girls hostel only |
| Admin | `ADMIN_PASSWORD` | Everything |

Use a different password for every login. A warden login can open only the warden page (not the scanner, reports or admin).

**What the page shows** (hostel students only; day scholars never appear):
* Tabs: Overall / Boys hostel / Girls hostel
* For the chosen date (default today, refreshes every 15 s): Currently OUT, Currently IN, Not scanned, Not-permitted rules, Blocked attempts
* Filters: search name/register no, department, year, status, warden rules (and direction in Movements)
* Views: Students, Movements (every IN/OUT), Blocked attempts, Remarks history
* CSV download of the current view

**Warden remarks and "not permitted":**
* Click **Remark** on a student: choose *Remark only*, *Not permitted to go OUT*, *Not permitted to come IN* or *Not permitted both*, type the reason, optional "valid until" date.
* When a not-permitted rule is active, the scanner and the security desk refuse that movement and show: `NOT PERMITTED to go OUT - Warden remark: ...`. **No gate log is created**; the attempt is saved under "Blocked attempts".
* A new rule replaces the old rule of that student. **Lift** removes it at any time. Rules with a valid-until date stop by themselves.
* Remark-only notes never block scanning.

**One-time setup:**
1. Supabase SQL Editor: run `supabase/migrations/202612020001_warden.sql`.
2. Set the 3 warden secrets (see above), then `supabase functions deploy tec-api`.
3. Push the website files to GitHub (Vercel redeploys).

---

## 9. Personal user accounts (admin creates staff / warden logins)

Page: **Admin dashboard > "Users & Activity"** (`/users.html`, admin only).

* **Create a login:** full name, username, role, password (type it or press *Generate*). Roles:
  * **Staff** - scanner, security desk, reports, student master
  * **Warden** - warden dashboard only (choose All hostels / Boys / Girls)
  * **Admin** - everything
* The password is shown once after creation with a *Copy* button; it is stored only as a PBKDF2 hash.
* **Edit** a user: change name / role / hostel, untick *Account active* to block, set a new password, unlock.
  Disable, delete, password reset or role change logs that user out within about 30 seconds.
* 5 wrong passwords lock the account for 10 minutes (admin can unlock). You cannot disable, demote or delete your own account.
* Staff and wardens log in with **"My account (username)"** on the login screen. The user's full name is saved as *Scanned by* on every scan.
* The old shared passwords (`ADMIN_PASSWORD`, `STAFF_PASSWORD`, warden secrets) still work. To stop using one, remove it: `supabase secrets unset STAFF_PASSWORD`.
  Keep `ADMIN_PASSWORD` until your own admin account is created and tested.

**Seeing all logs** (same page):
* *Login and activity log*: logins, wrong passwords, phone numbers viewed, warden remarks and decisions, outing decisions, setting and user changes. Filter by date, user, activity. CSV download.
* *Gate logs by user*: every IN/OUT with the login that scanned it. Reports page also has a "Scanned by" filter.

**One-time setup:** run `supabase/migrations/202612030001_users.sql` in the Supabase SQL Editor, then `supabase functions deploy tec-api`.

## 10. Warden permission requests

On the warden dashboard, tab **Permission requests**: pending requests of hostel students (only the warden's own hostel).
* **Approve / Reject** a waiting request (reject asks for a reason), **Mark returned** or **Cancel** an approved one.
* The count of waiting requests is shown on the dashboard and on the tab (auto refresh every 15 s).
* Requests are created when the admin turns on *Warden permission* and a hostel student is scanned, or from the security desk.
  After approval the student can be scanned. Mark the request *Returned* when the student is back; until then the approval stays valid.
* Every decision is saved in the activity log and mirrored to the Google Sheet.

---

## 11. Menus
* **Home page:** two menu cards - *Dashboards* (Admin, Warden, Users & activity) and *Instant reports* (Gate reports, Student master). Tap a card to open the list.
* **Security desk:** the top bar has the same two drop-down menus.

## 12. Fast scanning - what was done and how to read it

1. **One request per scan.** The browser now remembers the CORS permission check for 2 hours (`Access-Control-Max-Age`), so a scan is no longer "check, then scan" (two trips).
2. **Instant student on screen.** The scanner keeps a small local copy of the student list (name, department, year, hostel; no phone numbers). The student appears in about 0.03 s with "saving...", then the real result replaces it.
3. **Always warm.** The page opens the connection at load and pings the server function every 2.5 minutes, so there is no "cold start" delay on the next scan.
4. **Google Sheets runs after the reply** (already done before).
5. **Speed readout** after every saved scan: `⚡ 420 ms (server 38 ms)`.
   * total much bigger than server = internet/distance. Server time high = database.

**Check which code is deployed:** open the site, press F12, Console, run
`TEC_SUPABASE_API({action:'ping'}).then(console.log)` - it must show `version: "2026-12-06-users-speed"`.
If it shows no version, or the app says *Action '...' not supported*, the function was not deployed from the latest folder:
`npx.cmd supabase link --project-ref <ref>` then `npx.cmd supabase functions deploy tec-api` (run inside the latest folder).

**Region:** the database is in Tokyo (`TEC_FUNCTION_REGION = 'ap-northeast-1'` in `supabase-config.js`). From Chennai, a Mumbai database (ap-south-1) would cut the unavoidable network time by about 100 ms per scan.
