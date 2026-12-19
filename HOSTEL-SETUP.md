# Hostel monitoring + Student portal - setup (5 steps)

1. **Database** - Supabase > SQL Editor > run `supabase/migrations/202612170001_hostel_requests.sql`, then `supabase/migrations/202612180001_all_students.sql` (day scholars / all students)
2. **Push keys** - run `npx web-push generate-vapid-keys`, then set 3 secrets:
   `npx supabase secrets set VAPID_PUBLIC_KEY=... VAPID_PRIVATE_KEY=... VAPID_SUBJECT=mailto:you@college.edu`
3. **Deploy the function** - `npx supabase functions deploy tec-api` (ping should show version `2026-12-17-hostel-portal`)
4. **Deploy the website** (Vercel, as before). New pages: `hostel.html`, `student-portal/`
5. **Users** - Users & activity -> create logins with the new roles:
   - Principal (can approve), Other authority (HOD/dean; tick "Can approve" or leave view-only), Warden (boys / girls / all)
   - They log in at `/hostel.html`. Then press "Enable phone alerts" once on each phone / computer.

## Students
- Student portal = folder `student-portal/` (works at `/student-portal` now, or deploy that folder alone to its own domain; it only needs `config.js`).
- First time: "First time? Activate" -> register number + the mobile number registered in the student master + new password.
- Wrong / missing mobile? Warden or admin: Hostel monitoring -> "Student login" -> set password.
- All students (hostel and day scholars) can use it. Day scholars get Leave and Permission only (no Outing). Wardens see hostel students only; principal, other authorities and admin see everyone and can filter by Hostel / Day scholar, department and year.

## How it works
Student applies -> warden/principal/others get a live notification (red number on the bell, phone notification panel, app icon badge) -> approve/reject -> student is notified.
Gate scanner: approved request lets the student go OUT (when warden approval is on in Security desk settings), the scan marks it "Out now", the return scan marks it "Returned"; late returns notify staff. Hostel page shows Out now / Overdue / gate movement.

## Phones
Android Chrome: works directly. iPhone: Share -> Add to Home Screen, open from the icon (iOS 16.4+).

## Library (library.html)
Run `supabase/migrations/202612190001_library.sql`, deploy `tec-api` again. In Users & activity create a user with role **Librarian**; they log in at `/library.html`. Principal / other authorities can open it view-only.

## College permission (class incharge -> HOD -> principal)
Run `supabase/migrations/202612200001_college_permissions.sql`, deploy `tec-api` again.
- Users & activity: role "HOD / Class incharge / other authority" -> choose position, department (and year for class incharge). Admin sets the approval mode there (all levels in order, or approve directly / send on).
- Students: hostel students choose Hostel permission or College permission; day scholars get College permission only. HOD / class incharge log in at /hostel.html and see only their own department / year.

## Staff dashboard + Attendance dashboard
1. Run `supabase/migrations/202612210001_staff_dashboard.sql`, then deploy `tec-api` again (ping should show `2026-12-21-staff-dashboard`).
2. **Staff dashboard** = `staff.html` (principal, HOD, class incharge, other authorities, admin). Filter by college, department, year, hostel / day scholar. Shows first IN time, last scan, late count, attendance %, leave flags; click a student for the full day-by-day history. A class incharge / HOD opens on their own class / department.
3. **Attendance dashboard** = folder `attendance-dashboard/` (own login with the staff username; deploy it alone to its own domain, it only needs `config.js`). Pick department, year, date and hour, mark P / A / OD, save. Admin, HOD and class incharge can mark (any class); principal and other authorities are view-only. Past dates: last 7 days (admin: any date).
4. **Late rule** (barcode scans): first IN of the day after 8:30 AM (counted up to 3:00 PM) is late. Count in the chosen date range (default: this month): 1-3 no colour, 4 yellow, 5-7 orange, 8+ red. Change the numbers in `bandOf` and `LATE_FROM` in `tec-api/index.ts`.
5. **Continuous leave**: flagged when an approved Leave is more than 2 days, or a student is marked absent for more than 2 marked days in a row.

## Student reports (not groomed / suspended / other) with photo on Google Drive
1. Run the new part of `supabase/migrations/202612210001_staff_dashboard.sql` (adds `student_reports`), deploy `tec-api` again.
2. Google Drive: open `google-apps-script/drive-photos.gs`, follow the 4 steps at its top (new Apps Script project, `TOKEN` script property, deploy as web app), then set Supabase secrets `GOOGLE_DRIVE_WEBAPP_URL` and `GOOGLE_DRIVE_TOKEN`. Photos go to My Drive > "TEC Student Reports" > one folder per student.
3. Staff dashboard (`staff.html`): open a student > **Report this student** > reason (Not groomed well / Suspended with dates / Other with text), notes, take or choose a photo (resized on the phone before upload). The report stays in that student's history; the **Student reports** button lists all reports for the chosen filters. Suspended students show a red SUSPENDED badge in both dashboards while the suspension dates are active.
4. Reports cannot be edited or deleted from the dashboards, so the history stays reliable.
