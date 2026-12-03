# TEC Student Barcode — Supabase Edition

Use **README-UPDATE-INSTRUCTIONS.md** as the current, authoritative setup and maintenance guide. It includes Supabase configuration, migration, Edge Function deployment, optional Google Sheets mirror setup, update procedures, testing checklist and security limitations.

Supabase is the primary database. The browser uses only the anon/public key; the service-role key and Google Sheets mirror token must be stored as server-side Edge Function secrets.
