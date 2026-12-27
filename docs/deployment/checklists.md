# Production Checklists

Copy these into your deployment ticket and tick them off. Reference material
only — nothing here was executed against a production system.

---

## A. Environment checklist

Full template: [`production.env.example`](production.env.example).

### Required — the server misbehaves without these

- [ ] `NODE_ENV=production` — **the single most important value.** Unset means
      `cookie.secure=false` **and no HSTS**
- [ ] `HOST=127.0.0.1` — in production an unset HOST also defaults to loopback,
      but set it explicitly. Development without HOST binds all interfaces
- [ ] `PORT=3000` — must match the proxy's upstream
- [ ] `DATABASE_URL` — **absolute** `file:` path; parent directory exists and is
      writable
- [ ] `SESSION_SECRET` — ≥ 32 characters, high entropy, unique per deployment.
      Weak/default values and absent secrets make production **throw at startup**.
      Set `SESSION_SECRET_PREVIOUS` only while rotating, then remove it
- [ ] `CORS_ORIGINS=https://<your-host>[,<more-origin>]` — preferred allowlist;
      the legacy `CORS_ORIGIN` is still supported but loses if both are set.
      Production with neither allows same-origin requests only. `http://localhost:5173`
      makes every browser API call fail CORS
- [ ] `BACKUP_DIR` — absolute, outside the application tree
- [ ] `BACKUP_SCHEDULE_ENABLED=true` — default is `false` and fails silently
- [ ] `BACKUP_ENCRYPTION_MASTER_KEY` or `BACKUP_ENCRYPTION_MASTER_KEY_FILE` — 32-byte base64/hex key, required for encrypted backups; prefer `_FILE` with service-account-only permissions; missing key fails closed

### Required for the features you actually use

- [ ] `WHATSAPP_PROVIDER=openwa`
- [ ] `WHATSAPP_OPENWA_BASE_URL` — without the `/api` suffix; note the **silent
      fallback to `http://localhost:2785`** if unset
- [ ] `WHATSAPP_OPENWA_API_KEY` and `WHATSAPP_OPENWA_SESSION_ID` — both
      required; the CMS throws `WHATSAPP_CONFIGURATION_INVALID` without them
- [ ] `WHATSAPP_OPENWA_WEBHOOK_SECRET` — enables the OpenWA webhook; unset ⇒
      `503 WEBHOOK_NOT_CONFIGURED`
- [ ] `MEDIA_PUBLIC_BASE_URL` — reachable **from OpenWA**; unset ⇒ images are
      silently omitted from messages
- [ ] `MEDIA_PUBLIC_TOKEN_SECRET` — unset ⇒ public media fails closed (404)
- [ ] `GOOGLE_APPS_SCRIPT_URL` — must end in **`/exec`**
- [ ] `GOOGLE_APPS_SCRIPT_TOKEN` — must match the Apps Script
      `CMS_SHARED_SECRET` Script Property

### Optional tuning (defaults are reasonable)

- [ ] `SESSION_IDLE_TIMEOUT_MS` (default 30 min) and `SESSION_MAX_AGE_MS`
      (default 24 h); idle must be less than absolute. Password changes revoke
      all other sessions via a password fingerprint
- [ ] `LOGIN_MAX_ATTEMPTS` / `LOGIN_WINDOW_MS` / `LOGIN_LOCKOUT_MS`
      (5 / 15 min / 15 min)
- [ ] `BACKGROUND_WORK_ENABLED=true` only if background campaign processing/
      delivery is intended; `false` is an inspection-only HTTP server
- [ ] `SCHEDULER_POLL_INTERVAL_MS` (60 s), `SCHEDULER_BATCH_SIZE` (25)
- [ ] `WORKER_POLL_INTERVAL_MS` (5 s)
- [ ] `WHATSAPP_MAX_RETRIES` (3)
- [ ] `BACKUP_INTERVAL_HOURS` (24), `BACKUP_RETENTION_COUNT` (10)
- [ ] `SQLITE_JOURNAL_MODE=delete` — **keep `delete`**; do not enable `wal`

### Known silent-fallback variables (no startup error, wrong behaviour later)

| Variable | Falls back to | Symptom if unset |
|---|---|---|
| `NODE_ENV` | development | Insecure cookies, no HSTS |
| `CORS_ORIGINS` (preferred) / `CORS_ORIGIN` (legacy) | dev localhost:5173, production same-origin only | Browser API calls rejected or cross-origin blocked |
| `TRUSTED_PROXY_IPS` / `TRUST_PROXY_HOPS` | trust proxy disabled | `req.ip`/audit IPs may be the proxy IP behind a proxy |
| `WHATSAPP_OPENWA_BASE_URL` | `http://localhost:2785` | Sends to the wrong host |
| `SESSION_SECRET` (dev only) | random per boot | Sessions die on every restart |
| `MEDIA_PUBLIC_BASE_URL` | `''` | Images silently missing from messages |
| `GOOGLE_APPS_SCRIPT_*` | `''` | Sync fails only when invoked |
| `BACKUP_SCHEDULE_ENABLED` | `false` | No backups, ever |
---

## B. Security checklist

### Runtime / network

- [ ] `NODE_ENV=production`
- [ ] `HOST=127.0.0.1` — the Express port is **not** publicly reachable;
      production without HOST also defaults to loopback
- [ ] Firewall: only 80/443 open; **3000 is loopback-only**
- [ ] HTTPS terminated at the reverse proxy
- [ ] `X-Forwarded-Proto` sent by the proxy (verified by a successful login)
- [ ] Set exactly one of `TRUSTED_PROXY_IPS` or `TRUST_PROXY_HOPS` so the
      proxy is trusted; otherwise leave both unset (trust proxy disabled) and
      expect `req.ip`/audit IPs to be the proxy address
- [ ] `CORS_ORIGINS` is the production origin allowlist (legacy `CORS_ORIGIN`
      also works if `CORS_ORIGINS` is unset)
- [ ] HSTS is emitted (when `NODE_ENV=production`) — confirm HTTPS works
      **before** relying on it, since HSTS can lock out plain HTTP for up to a
      year

### Cookies and sessions (set by the application — verify, do not reconfigure)

- [ ] `HttpOnly` ✅
- [ ] `Secure` ✅ (only when `NODE_ENV=production`)
- [ ] `SameSite=Strict` ✅ — requires SPA and API on the **same origin**
- [ ] `SESSION_SECRET` unique, ≥ 32 chars, high entropy, never committed;
      `SESSION_SECRET_PREVIOUS` only during rotation
- [ ] `SESSION_IDLE_TIMEOUT_MS` / `SESSION_MAX_AGE_MS` set within policy; idle
      < absolute; password changes revoke other sessions
- [ ] Accepts that **MemoryStore** forces a single process and loses sessions
      on restart; the background worker/scheduler are also process-local, so
      run exactly one instance

### Secrets

- [ ] OpenWA API key never logged; `GET /api/whatsapp/status` returns only
      `apiKeyConfigured` and a **masked** session id
- [ ] `WHATSAPP_OPENWA_WEBHOOK_SECRET` configured
- [ ] `MEDIA_PUBLIC_TOKEN_SECRET` configured
- [ ] Logs contain **no** tokens, passwords or `SESSION_SECRET`
- [ ] `.env` is git-ignored and never committed
- [ ] Real values never pasted into tickets, chat or screenshots

### Backup encryption and key custody

- [ ] `BACKUP_ENCRYPTION_MASTER_KEY` or `BACKUP_ENCRYPTION_MASTER_KEY_FILE` is set to a 32-byte base64/hex key; backups verify successfully
- [ ] The key file is readable only by the service account (Windows ACL / POSIX `chmod 600` and owner); it is not in `BACKUP_DIR`, the app tree, Git, tickets, or logs
- [ ] A tested offline recovery copy exists under the organisation's key procedure; losing the current key makes encrypted backups unrecoverable
- [ ] Rotation procedure is tested with a non-production backup: set the retired key as `BACKUP_ENCRYPTION_MASTER_KEY_PREVIOUS(_FILE)`, re-encrypt or retire old backups, then remove the previous key
- [ ] The previous key is removed only after every backup that needs it has been re-encrypted or retired
- [ ] No backup master key appears in logs, crash dumps, or the audit metadata

### Filesystem

- [ ] Production **database outside** the replaceable application directory
- [ ] **Backup directory outside** the replaceable application directory
- [ ] Service account has **minimum** rights: read/write on the persistent data
      directories only, not Administrator
- [ ] Logs written outside the application tree, with rotation
- [ ] The application directory is **never moved** after first deploy
      (`Media.storagePath` stores absolute paths — see `README.md` §C.3)

### Process

- [ ] Exactly **one** instance: no `cluster`, no `instances > 1`, no `--scale`
- [ ] Automatic restart configured (NSSM `AppExit Default Restart` / PM2
      `autorestart`)
- [ ] Only one `node.exe ... apps/server/dist/index.js` after start
---

## C. Google Sheets operational checklist

Setup detail: [`../google-apps-script-setup.md`](../google-apps-script-setup.md).

- [ ] Apps Script project is deployed as a **Web App**
- [ ] **Execute as: Me** (the Sheet owner's account)
- [ ] Deployment access permits the CMS to call it
- [ ] `GOOGLE_APPS_SCRIPT_URL` is the **deployed `/exec`** URL
- [ ] ❌ **Never** a `/dev` URL — the shared secret is exposed in page source
- [ ] `GOOGLE_APPS_SCRIPT_TOKEN` matches the Apps Script Script Property named
      **`CMS_SHARED_SECRET`**
- [ ] The deployment URL is recorded — redeploying Apps Script creates a **new**
      URL and silently breaks sync
- [ ] The Sheet stays **private**; access is via the bridge only

### Behaviour to be aware of

- [ ] Sync is **idempotent** — phone-number deduplication means a repeat run
      updates rather than duplicates
- [ ] Blank Sheet values **preserve** the existing CMS value
- [ ] Rows without consent are skipped
- [ ] **Partial writes are possible** if a run fails midway — safe, because a
      re-run converges
- [ ] Missing language/columns remain backward-compatible
- [ ] A bad URL is a **runtime** error, not a startup error
- [ ] Requests time out after **20 s** (Pass 3) and return
      `APPS_SCRIPT_NETWORK_ERROR`

---

## D. Webhook operational checklist

For `POST /api/webhooks/whatsapp/openwa`.

- [ ] Public HTTPS URL reachable **from OpenWA**
- [ ] Proxy forwards the request with the **method `POST`** intact
- [ ] `Content-Type: application/json` reaches Express unchanged
- [ ] Request body arrives **byte-for-byte**
- [ ] `X-OpenWA-Signature` header forwarded untouched
- [ ] No body rewriting, re-serialisation or decompression at the proxy
- [ ] `gzip` disabled on the webhook location
- [ ] Caching disabled for that path
- [ ] Body limit ≥ 1 MB (the Express limit); 10 MB globally is fine
- [ ] `WHATSAPP_OPENWA_WEBHOOK_SECRET` set on **both** sides
- [ ] Endpoint is **not** reachable without the secret (it fails closed `503`)

**Do not test this against the real OpenWA service.** Changing the route or
transforming the body breaks HMAC verification; see
[`reverse-proxy/README.md`](reverse-proxy/README.md) §3.

---

## E. Infrastructure prerequisites (before deployment)

- [ ] Persistent server / host (always-on)
- [ ] Reverse proxy installed and configured (serves `apps/web/dist`, proxies `/api`)
- [ ] TLS certificate obtained and installed
- [ ] DNS record pointing the hostname at the host
- [ ] Process supervisor installed (NSSM or PM2), **one instance**, auto-restart
- [ ] **Exactly ONE Node process** running `apps/server/dist/index.js`
- [ ] Persistent **database** directory — outside the repository
- [ ] Persistent **backup** directory — outside the application tree
- [ ] Persistent **application** directory — fixed permanently (absolute media paths)
- [ ] Persistent `storage/uploads` — survives in-place upgrades

> **Multiple Node instances are NOT supported.** `express-session` MemoryStore is
> process-local and the campaign scheduler + queue worker are process-local
> `setInterval` loops. A second instance causes non-shared sessions and
> **duplicate WhatsApp sends**. Never use `cluster`, `instances > 1`,
> `pm2 --scale`, or an IIS node pool.

## F. Production ADMIN account

- [ ] **`prisma/seed.ts` was NOT run in production**
- [ ] The seed email `admin@japa.local` is **not** in use
- [ ] The seed development password is **not** in use anywhere
- [ ] The first ADMIN was created through the application's supported user
      creation flow (`POST /api/users` or **Users → Add user**)
- [ ] The password is **strong and unique**, satisfying the application's
      existing **8–128 character** validation
- [ ] The strong-password ADMIN can log in and reach an ADMIN-only screen
      (**Users** / **Settings**)
- [ ] Any temporary bootstrap account has been **removed or re-passworded**
- [ ] The production password is **not** documented, printed, screenshotted, or
      stored in `.env`, a ticket, a log, or Git

## G. Pre-launch gate

Do not launch until **every** box above is ticked and:

- [ ] Production `.env` passes the **full preflight table**
(`runbook-deploy.md` step 5a) — `NODE_ENV=production`, `HOST=127.0.0.1`,
       `CORS_ORIGINS` = exact origin(s), absolute external `DATABASE_URL` and
       `BACKUP_DIR`, `BACKUP_SCHEDULE_ENABLED=true`, `SQLITE_JOURNAL_MODE=delete`,
       `BACKUP_ENCRYPTION_MASTER_KEY(_FILE)`, `BACKGROUND_WORK_ENABLED` set to
       the intended mode, and exactly one proxy trust setting if behind a reverse proxy
- [ ] Database safety gate (`runbook-deploy.md` §6a) — all 6 checks pass
- [ ] Backup safety gate (`runbook-deploy.md` §18a) — all 9 checks pass
- [ ] The final pre-launch order (`runbook-deploy.md` §H2) has been followed in
      sequence, steps 1–24