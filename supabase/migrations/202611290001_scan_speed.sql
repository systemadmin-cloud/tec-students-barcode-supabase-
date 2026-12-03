-- Speeds up the per-scan "latest log for this student" lookup (duplicate check + auto IN/OUT).
create index if not exists gate_logs_barcode_ts_idx on gate_logs(barcode_id, timestamp desc);
