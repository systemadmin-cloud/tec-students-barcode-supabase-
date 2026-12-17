# TEC Student Barcode — update and deployment guide

> **Start with SETUP-GUIDE.md** (latest: password login, Daily_Log/Gate_Log sheets, reports).

## What this build changes
- Supabase Edge Function is the application API; scanner, admin, reports, student master and landing-page pending counter use `supabase-api.js`.
- Supabase is the primary database. CSV exports are generated in the browser from Supabase results.
- Database migration adds indexes and a durable Sheets sync queue foundation.
- The Google Sheets mirror remains optional and must be configured on the Edge Function server, never in frontend files.

## First-time setup
1. Create/open your Supabase project.
2. In **SQL Editor**, run `supabase/migrations/202611260001_tec_schema.sql`.
3. In Project Settings → API, copy the **Project URL** and **anon/public key** only. Edit `supabase-config.js` and replace `https://YOUR-PROJECT.supabase.co` and `YOUR-ANON-KEY`.
4. Deploy the Edge Function: install Supabase CLI, log in, link your project, then run:
   ```bash
   supabase link --project-ref YOUR_PROJECT_REF
   supabase functions deploy tec-api
   ```
5. Set Edge Function secrets in Supabase Dashboard → Edge Functions → Secrets (or CLI): `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`. The service-role key must stay server-side.
6. Import `supabase/students_import.csv` into `students` only after checking the column mapping. `barcode_id` should contain `STU` + register number, e.g. `STU312625631005`; `register_no` should contain the plain register number.
7. Upload the folder contents to your existing GitHub repository and let Vercel deploy. Ensure `supabase-config.js` is included in the deployed root.
8. Open the deployed site and test `ping`/connection, student lookup, one scan, dashboard, reports, student search and outing approval before live use.

## Optional Google Sheets mirror
1. Create a dedicated Google Sheet with tabs `Gate_Logs`, `Outing_Requests`, `Staff_Permissions`, `System_Settings`, and `System_Audit`.
2. Open Extensions → Apps Script and paste `google-sheets-mirror.gs`. Change `MIRROR_TOKEN` to a long random value.
3. Deploy as a Web App executing as the owner. Restrict access appropriately for your institution and copy the `/exec` URL.
4. Add `GOOGLE_SHEETS_WEBAPP_URL` and `GOOGLE_SHEETS_TOKEN` as Edge Function secrets. Never add either secret to browser JS.
5. Verify rows are arriving in Sheets. If Sheets is temporarily unavailable, Supabase remains the primary record. Use the queue/sync monitoring process before relying on Sheets as a backup.

## How to update any file later
- **Branding/text/layout:** edit the relevant `.html` or `common.css` file, commit and push to GitHub; Vercel redeploys.
- **Scanner behavior/shared UI:** edit `common.js`.
- **Public Supabase URL/key:** edit `supabase-config.js` (anon key only).
- **Database columns/indexes:** create a NEW migration file with a later timestamp; do not overwrite a migration already applied in production.
- **API/business logic:** edit `supabase/functions/tec-api/index.ts`, then deploy with `supabase functions deploy tec-api`.
- **Google Sheets mirror format:** edit `google-sheets-mirror.gs` and redeploy the Apps Script web app as a new version.
- **Student list:** import/update `students` in Supabase; don't edit `students_import.csv` expecting the live database to change automatically.
- After every change: test with one known student, one unknown barcode, manual IN/OUT, scan mode settings, outing request/approval, daily/monthly report download, student master export, and Sheets sync.

## Important security note
The browser must never contain the Supabase service-role key or Google Sheets mirror token. Only the anon/public key belongs in `supabase-config.js`; the Edge Function uses server-side secrets. Restrict access to administrative actions before production use; the current UI is not a replacement for staff authentication.

## Current limitations to validate before production
This is a code package, not a deployed or remotely tested system. Supabase project credentials, Edge Function deployment, staff authentication/authorization, actual Sheets delivery and real student-data import must be completed and tested in your accounts. Do not treat a successful Vercel deployment alone as proof that database operations work.
