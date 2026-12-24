# Phase R1 — Windows Staging Environment Preparation Report

**Generated:** 2026-11-30  
**Source:** Read-only inspection of Windows machine at `C:\Users\DELL\Desktop\Bulk send guruvara`  
**Status:** INSPECTION ONLY — No setup performed

---

## 1. Windows Environment Status

| Property | Value | Notes |
|---|---|---|
| **OS** | Windows 11 Pro, Build 26200 (10.0.26200) | x64 |
| **Architecture** | x64 | Compatible |
| **Total RAM** | 16.17 GB | Sufficient |
| **Available RAM** | 3.41 GB | Low — other processes using ~13 GB |
| **C: Drive Free** | 46.20 GB | Sufficient for staging |
| **Node.js** | v24.18.0 | ✅ **LTS+** (requires v20+) |
| **npm** | 11.16.0 | ✅ Available |
| **Git** | 2.55.0.windows.5 | ✅ Available |

**Assessment:** ✅ **Ready** — All runtime prerequisites met.

---

## 2. Runtime/Dependency Readiness

| Component | Status | Notes |
|---|---|---|
| **Node.js v20+** | ✅ v24.18.0 | Exceeds requirement |
| **npm** | ✅ 11.16.0 | Workspaces supported |
| **Git** | ✅ 2.55.0 | Read-only operations OK |
| **Project dependencies** | ✅ Installed | `node_modules` present in root, `apps/server`, `apps/web` |
| **Prisma client** | ✅ Generated | Verified by successful test runs |
| **Server build** | ✅ `apps/server/dist/index.js` exists | Built with `npm run build` |
| **Web build** | ✅ `apps/web/dist/` exists | Built with Vite |
| **Migrations** | ✅ 11 migrations present | Including baseline `20260918000000` |

**Assessment:** ✅ **Ready** — All dependencies installed, builds complete, Prisma client generated.

---

## 3. Project Readiness

| Item | Status | Notes |
|---|---|---|
| **Repository** | `japa-message-cms-recovery-final` | Recovery complete, Phase P passed |
| **Git status** | Modified files + untracked | Recovery artifacts, test DBs, deployment report |
| **Test databases** | ~40 `phase-p-*.db` files | From Phase P test runs (disposable) |
| **Existing backups** | 7 backup sets in `storage/backups/` | From Phase P verification |
| **Debug logs** | Present in `apps/server/` | From Phase P test runs |

**Assessment:** ✅ **Ready** — Project is in verified post-recovery state. Test artifacts can be cleaned before staging setup.

---

## 4. Port/Process Conflicts

### Active Conflicts

| Port | Process | PID | Conflict |
|---|---|---|---|
| **3000** | `node.exe` (existing CMS instance) | 25280 | **YES** — Target port for staging CMS |
| 8090 | Unknown process | 25272 | Minor — not used by CMS |
| 80/443 | Various (browser/system) | — | Normal — not used directly by CMS |

### Node.js Processes Running (6 total)

| PID | Likely Purpose |
|---|---|
| 25280 | **Existing CMS on port 3000** — must stop for staging |
| 18304 | Related to existing CMS |
| 8156, 29116 | `npx tsx` — likely test/watch processes |
| 16996, 21092 | npm/tsx child processes |

**Blocker:** **Port 3000 occupied by existing CMS process (PID 25280).** This must be stopped before staging CMS can start.

**Recommendation:** Stop the existing process cleanly (not `taskkill /F`) to release SQLite file locks.

---

## 5. Recommended Staging Directory Structure

### Isolation Principle
The staging environment must be **completely separate** from:
- The recovery repository (`japa-message-cms-recovery-final`)
- Any existing CMS instance (the one on port 3000)
- Any production data

### Proposed Structure

```
D:\japa-staging\                          ← Staging root (choose drive with space)
├── app\                                  ← Staging application directory (FIXED forever)
│   ├── apps/
│   │   ├── server/
│   │   │   ├── dist/                     ← Built server (copied from recovery)
│   │   │   ├── node_modules/             ← Copied or `npm ci --production`
│   │   │   └── package.json
│   │   └── web/
│   │       ├── dist/                     ← Built SPA (copied from recovery)
│   │       └── package.json
│   ├── prisma/
│   │   └── schema.prisma                 ← Required at runtime
│   ├── storage/
│   │   └── uploads/                      ← Media uploads (ABSOLUTE paths in DB)
│   ├── .env                              ← Staging environment config
│   └── logs/                             ← Application logs
├── data\
│   └── db\
│       └── japa-staging.db               ← Staging SQLite database
├── backups\                              ← Staging backups (BACKUP_DIR)
│   └── (backup archives + manifests)
└── logs\                                 ← Service/process logs
```

### Key Separation Rules

| Resource | Staging Path | Recovery/Repo Path | Notes |
|---|---|---|---|
| **Application** | `D:\japa-staging\app\` | `C:\...\japa-message-cms-recovery-final\` | **Never the same** |
| **Database** | `D:\japa-staging\data\db\japa-staging.db` | `C:\...\phase-p-*.db` | **New, empty database** |
| **Media** | `D:\japa-staging\app\storage\uploads\` | `C:\...\storage\uploads\` | Separate — absolute paths in DB |
| **Backups** | `D:\japa-staging\backups\` | `C:\...\storage\backups\` | **Outside app tree** |
| **Logs** | `D:\japa-staging\logs\` | `C:\...\apps\server\*.log` | Separate |

---

## 6. Recommended Startup Method for Staging

### Option A: Manual Process (Recommended for Initial Validation)

```powershell
# 1. Stop existing CMS on port 3000
taskkill /PID 25280  # or use service manager if it's a service

# 2. Copy application to staging directory
robocopy "C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final" "D:\japa-staging\app" /E /XD node_modules .git storage\backups prisma\data

# 3. Install production dependencies in staging
cd D:\japa-staging\app
npm ci --workspaces --omit=dev

# 4. Generate Prisma client
npx prisma generate --schema=prisma/schema.prisma

# 5. Create staging .env (see Section 8)

# 6. Run manually for validation
set NODE_ENV=production
set HOST=127.0.0.1
set PORT=3000
set DATABASE_URL=file:D:/japa-staging/data/db/japa-staging.db
set BACKUP_DIR=D:/japa-staging/backups
set BACKUP_SCHEDULE_ENABLED=false
set BACKGROUND_WORK_ENABLED=false
set WHATSAPP_PROVIDER=none
set SESSION_SECRET=<generate 64-char hex>
set CORS_ORIGIN=http://localhost:3000  # or staging domain
node apps/server/dist/index.js
```

### Option B: NSSM Windows Service (For Persistent Staging)

See Section 7 for comparison.

---

## 7. NSSM vs Manually Managed Process Comparison

| Criterion | **Manual (Foreground)** | **NSSM Windows Service** |
|---|---|---|
| **Startup speed** | Immediate | Service start delay (~5-10s) |
| **Visibility** | Console output visible | Logs to files only |
| **Debugging** | Easy — see all output | Harder — check log files |
| **Auto-restart** | ❌ Manual | ✅ `AppExit Default Restart` |
| **Survives logout** | ❌ Dies on logout | ✅ Runs as SYSTEM |
| **Log rotation** | Manual | ✅ `AppRotateFiles/Bytes` |
| **Environment mgmt** | Session env vars | `AppEnvironmentExtra` (persistent) |
| **Suitable for** | **Initial validation, debugging** | **Persistent staging, CI/CD** |
| **Single instance guarantee** | Manual discipline | `AppMaxInstances 1` enforced |

### Recommendation

**Start with Manual** for initial validation (Steps 1-10 below), then **switch to NSSM** once staging is validated and needs to persist across reboots/logouts.

---

## 8. Required Configuration (Staging `.env`)

Create `D:\japa-staging\app\.env` with:

```env
# === Core Runtime ===
NODE_ENV=production
HOST=127.0.0.1
PORT=3000

# === Database ===
DATABASE_URL="file:D:/japa-staging/data/db/japa-staging.db"
SQLITE_JOURNAL_MODE=delete

# === Sessions / Auth ===
SESSION_SECRET="<GENERATE: node -e \"console.log(require('crypto').randomBytes(48).toString('hex'))\">"
SESSION_MAX_AGE_MS=86400000
LOGIN_MAX_ATTEMPTS=5
LOGIN_WINDOW_MS=900000
LOGIN_LOCKOUT_MS=900000

# === Reverse Proxy / CORS ===
CORS_ORIGIN=http://localhost:3000

# === Media (not used without OpenWA) ===
MEDIA_PUBLIC_BASE_URL=
MEDIA_PUBLIC_TOKEN_SECRET=

# === WhatsApp Provider (SAFE MODE) ===
WHATSAPP_PROVIDER=none
WHATSAPP_OPENWA_BASE_URL=http://localhost:2785
WHATSAPP_OPENWA_API_KEY=
WHATSAPP_OPENWA_SESSION_ID=
WHATSAPP_OPENWA_WEBHOOK_SECRET=
WHATSAPP_MAX_RETRIES=3

# === Google Sheets (optional) ===
GOOGLE_APPS_SCRIPT_URL=
GOOGLE_APPS_SCRIPT_TOKEN=
GOOGLE_SHEETS_SPREADSHEET_ID=
GOOGLE_SHEETS_TAB_NAME=Form Responses 1

# === Backup ===
BACKUP_DIR=D:/japa-staging/backups
BACKUP_SCHEDULE_ENABLED=false
BACKUP_INTERVAL_HOURS=24
BACKUP_SCHEDULER_POLL_INTERVAL_MS=60000
BACKUP_RETENTION_COUNT=10

# === Scheduler / Worker (DISABLED) ===
SCHEDULER_POLL_INTERVAL_MS=60000
SCHEDULER_BATCH_SIZE=25
WORKER_POLL_INTERVAL_MS=5000
BACKGROUND_WORK_ENABLED=false
```

**Generate `SESSION_SECRET`:**
```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

---

## 9. Exact Next Setup Steps (In Order)

### Phase 1: Cleanup & Preparation
1. **Stop existing CMS on port 3000**
   ```powershell
   taskkill /PID 25280
   # Verify: netstat -ano | findstr :3000 (should be empty)
   ```

2. **Clean test artifacts from recovery repo (optional but recommended)**
   ```powershell
   cd "C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final"
   del phase-p-*.db
   del *.log
   del auth-debug.log
   del debug-*.log
   ```

### Phase 2: Create Staging Directories
3. **Create directory structure**
   ```powershell
   New-Item -ItemType Directory -Force D:\japa-staging\app
   New-Item -ItemType Directory -Force D:\japa-staging\data\db
   New-Item -ItemType Directory -Force D:\japa-staging\backups
   New-Item -ItemType Directory -Force D:\japa-staging\logs
   ```

### Phase 3: Deploy Application
4. **Copy application (exclude dev artifacts)**
   ```powershell
   robocopy "C:\Users\DELL\Desktop\Bulk send guruvara\japa-message-cms-recovery-final" "D:\japa-staging\app" /E /XD node_modules .git storage\backups prisma\data /XF *.db *.log phase-p-test.mts DEPLOYMENT_PREPARATION_REPORT.md
   ```

5. **Install production dependencies**
   ```powershell
   cd D:\japa-staging\app
   npm ci --workspaces --omit=dev
   ```

6. **Generate Prisma client**
   ```powershell
   npx prisma generate --schema=prisma/schema.prisma
   ```

### Phase 4: Configure Environment
7. **Create staging `.env`** (use template in Section 8)
   ```powershell
   # Generate SESSION_SECRET first:
   $secret = node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   # Write .env with the secret and all staging values
   ```

8. **Verify `.env` values** — ensure all paths are absolute, `DATABASE_URL` points to staging DB, `BACKUP_DIR` outside app tree.

### Phase 5: Initialize & Validate
9. **Initialize database (first run creates it)**
   ```powershell
   cd D:\japa-staging\app
   npx prisma db push --schema=prisma/schema.prisma
   ```
   Expected: `SQLite database japa-staging.db created... Your database is now in sync`

10. **Start manually for validation**
    ```powershell
    node apps/server/dist/index.js
    ```
    Verify startup log shows:
    ```
    SQLite runtime ready (journal_mode=delete, busy_timeout=5000ms)
    Server is running on port 3000 (bound to 127.0.0.1)
    Background work DISABLED (BACKGROUND_WORK_ENABLED=false): execution queue worker and campaign scheduler will NOT start
    Backup scheduler DISABLED (BACKUP_SCHEDULE_ENABLED=false): automatic backups will NOT run
    ```

11. **Run validation checks**
    - `curl http://127.0.0.1:3000/api/health` → `{"success":true,"data":{"status":"ok",...}}`
    - Create admin user via `POST /api/users` or UI
    - Login, verify dashboard, recipients, messages, campaigns load
    - Create manual backup: `POST /api/backups` → verify 3 files in `D:\japa-staging\backups\`

### Phase 6: (Optional) Install as Service
12. **If validation passes, install NSSM service** (see `docs/deployment/process-supervisor/README.md`)

---

## 10. Blockers

| # | Blocker | Severity | Resolution |
|---|---|---|---|
| 1 | **Port 3000 occupied by existing CMS (PID 25280)** | **HIGH** | Stop existing process before staging startup |
| 2 | **Available RAM only 3.4 GB** | **MEDIUM** | Close unnecessary apps; Node + SQLite needs ~500MB |
| 3 | **NSSM not installed** | **LOW** | Download from trusted source if service needed |
| 4 | **PM2 not installed** | **LOW** | `npm install -g pm2` if preferred over NSSM |
| 5 | **No reverse proxy configured** | **LOW** | For staging, direct `http://127.0.0.1:3000` works; proxy needed for HTTPS/CORS |
| 6 | **Recovery repo has 40+ test DB files** | **LOW** | Clean before copying to staging |

---

## Summary

| Aspect | Status |
|---|---|
| **Windows environment** | ✅ Ready (Win 11, Node 24, npm 11, Git 2.55) |
| **Project readiness** | ✅ Recovery complete, builds exist, deps installed |
| **Port conflict** | ⚠️ **Blocker** — Port 3000 in use by existing CMS |
| **Disk space** | ✅ 46 GB free |
| **Staging isolation plan** | ✅ Defined (separate `D:\japa-staging\`) |
| **Safe mode config** | ✅ Defined (WHATSAPP_PROVIDER=none, BACKGROUND_WORK_ENABLED=false) |
| **Next action** | Stop PID 25280, then execute Steps 1-11 |

**Ready to proceed with setup once existing CMS on port 3000 is stopped.**