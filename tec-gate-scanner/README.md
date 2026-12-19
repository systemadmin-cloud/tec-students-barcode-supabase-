# TEC Gate Scanner  (Link 1)
Only the barcode scanning page. Nothing else is inside this folder.

* index.html  - camera scan (phone) + USB scanner / typed register number, ENTRY / EXIT
* Login: Staff (security) username or the shared Staff password.
* /scan and /desk redirect to the home page, so old bookmarks still work.

Deploy: new Vercel project -> Root Directory = this folder (tec-gate-scanner). No build command.
Vercel Root Directory must be exactly `tec-gate-scanner` (no leading/trailing slash or space).
