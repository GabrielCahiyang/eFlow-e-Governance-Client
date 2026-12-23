# eFlow Weekly Automated Backup Setup (₱0/year)

Every **Sunday at 3:00 AM PHT** (and on demand via **Run workflow**), `.github/workflows/weekly-backup.yml` automatically:
1. Dumps the live Supabase Postgres database (`pg_dump --format=custom`) and verifies it with `pg_restore --list`.
2. Incrementally fetches only new/changed files from your Supabase Storage buckets (`budget-receipts`, `office-petty-receipts`, `task-attachments`, `m7-work-evidence`, `project-library`, `conversation-images`, `profile-avatars`, `task-comment-attachments`).
3. Encrypts everything with **AES-256-CBC (PBKDF2, 200,000 iterations)** and verifies round-trip checksums before upload.
4. Uploads straight to a private **LEDIPO Google Drive** folder (`eFlow-Backups/`) and retains the **newest 12 weekly database snapshots** (~3 months, < 100 MB total). No backups are ever committed to Git or stored as public GitHub artifacts.

---

## One-Time Setup (~5 minutes)

### 1. Create a Google Drive `rclone` config on your PC
1. Install `rclone` (Windows: `winget install Rclone.Rclone`).
2. Run `rclone config`:
   - `n` (New remote) → name it **`gdrive`** (exact name required).
   - Storage: choose **Google Drive** (`drive`).
   - Leave `client_id` / `client_secret` blank (or use your own OAuth app).
   - Scope: `1` (Full access) or `3` (`drive.file` — access only files created by rclone).
   - Sign in with the **LEDIPO official Google account** when the browser opens.
3. Verify it works:
   ```powershell
   rclone mkdir gdrive:eFlow-Backups
   rclone lsd gdrive:eFlow-Backups
   ```
4. Print your config file path (`rclone config file`) and copy its full contents (the `[gdrive]` block).

### 2. Add 4 Repository Secrets in GitHub
Open **GitHub → Repository → Settings → Secrets and variables → Actions → New repository secret**:

| Secret Name | Value |
|---|---|
| `EFLOW_DATABASE_URL` | Your Supabase **Session Pooler** IPv4 connection string (`postgresql://postgres.ixnfphgjyelhckjwjkdv:<DB_PASSWORD>@aws-0-<region>.pooler.supabase.com:5432/postgres`). **Important:** GitHub Actions runners are IPv4-only — use the Session Pooler URL, not the IPv6-only direct host. |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase project `service_role` secret key (used only to list/download Storage receipts). |
| `BACKUP_ENCRYPTION_PASSPHRASE` | Strong 24+ character passphrase. **Store a copy in LEDIPO's offline password vault / sealed envelope — backups cannot be decrypted without it.** |
| `RCLONE_GDRIVE_CONFIG` | Full contents of your `rclone.conf` containing the `[gdrive]` section. |

*(Optional repository variable: `BACKUP_GDRIVE_FOLDER`, defaults to `eFlow-Backups`.)*

### 2b. Optional: Enable the 1-Click "Run Backup Now" Button Inside eFlow Admin
Even without this step, Admin → **Backup** displays live Supabase DB & Storage meters plus every completed/failed weekly backup logged by GitHub Actions.

To also let an Admin trigger a cloud backup directly from eFlow's Admin → **Backup** screen:
1. Create a GitHub **Fine-grained Personal Access Token** scoped **only** to `Rivaly-Kun/eFlow-e-Governance-Project` with **Actions: Read and write** (zero code/repo write access).
2. Add it to **Supabase Dashboard → Edge Functions → Secrets** as:
   - `GITHUB_BACKUP_TOKEN` = your fine-grained token.

### 3. Trigger & Verify the First Backup
1. Go to **GitHub → Actions → Weekly eFlow Backup (Supabase -> Google Drive) → Run workflow**.
2. Confirm the job turns green and check `eFlow-Backups/db-snapshots/eflow-db-<date>_<time>PHT/` + `eFlow-Backups/storage-mirror/` in Google Drive.
3. GitHub automatically emails the repository owner if any weekly run fails.

---

## Verifying & Restoring a Backup

Download a snapshot folder (`database.dump.enc` + `manifest.json`) from Google Drive, then:

### Dry-run integrity check (Linux / macOS / Git Bash / WSL)
```bash
export BACKUP_ENCRYPTION_PASSPHRASE='your-passphrase'
./scripts/restore-backup.sh ./eflow-db-2026-12-27_0300PHT
```

### Full restore to a fresh Supabase project
```bash
export BACKUP_ENCRYPTION_PASSPHRASE='your-passphrase'
export RESTORE_DATABASE_URL='postgresql://postgres.<new-ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres'
./scripts/restore-backup.sh ./eflow-db-2026-12-27_0300PHT --apply
```

### Decrypt mirrored Storage receipts & evidence
```bash
export BACKUP_ENCRYPTION_PASSPHRASE='your-passphrase'
./scripts/restore-backup.sh --decrypt-storage ./storage-mirror/files ./restored-storage
```
Then re-upload each bucket subfolder inside `./restored-storage/<bucket>/` to the matching Supabase Storage bucket.
