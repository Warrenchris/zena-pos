# Droplet deployment files (corrected set)

## Where each file goes (repo root = zena-pos)

| File here | Replaces / creates |
|---|---|
| `docker-compose.prod.yml` | replaces `docker-compose.prod.yml` |
| `frontend/nginx.conf` | replaces `frontend/nginx.conf` |
| `frontend/nginx/security-headers.conf` | replaces `frontend/nginx/security-headers.conf` |
| `frontend/Dockerfile.prod` | replaces `frontend/Dockerfile.prod` |
| `backend/Dockerfile.prod` | replaces `backend/Dockerfile.prod` |
| `scripts/db-grants.sh` | NEW `scripts/db-grants.sh` (`chmod +x` not required, compose runs it with bash) |

Still to be created by the backup branch: `backend/Dockerfile.backup` (MySQL **8.4** client; the
Alpine `mysql-client` is MariaDB's and fails against 8.4) and `.env.backup` on the server.

## What was fixed (finding IDs from the rehearsal)

| ID | Fix |
|---|---|
| DRP-01 | nginx terminates TLS on 443; `X-Forwarded-Proto` is set from `$scheme`, never from the client; port 80 only serves the internal healthcheck |
| DRP-02 | `/app/backups` created and owned by `node`; named volumes for uploads, logs, backups |
| DRP-05 | `mysql:8.4`; removed `--default-authentication-plugin`; `innodb_redo_log_capacity`; `start_period: 90s` |
| DRP-06 | `ai-service` added (internal network only, no outbound internet) |
| DRP-07 | Named volumes: `uploads_prod`, `logs_prod`, `mysql_prod_backups`, data volumes |
| DRP-08 | Frontend healthcheck uses `127.0.0.1`; backup-scheduler has its own healthcheck |
| DRP-09 | Order is now: mysql up -> one-off migrate (migration account) -> one-off grants (root) -> web containers |
| DRP-10 | `server_tokens off`; headers re-included in every location; HSTS; stricter CSP (no wildcard `connect-src`) |
| DRP-11 | Memory limits: 2.9 GB total for long-running containers |
| DRP-12 | Frontend build args required; build fails if `VITE_API_URL` is missing |

## New findings in the files you sent

1. **nginx cached `sw.js` and the HTML shell for one year** (regex matched every `.js`). Users would stay on old app versions. Fixed: only `/assets/` is immutable.
2. **nginx cached the backend IP forever.** Recreating the backend container gave 502s until nginx restart. Fixed with the Docker resolver and a variable in `proxy_pass`.
3. **`allkeys-lru` on Redis** can silently evict revocation and suspension keys. Now `noeviction`.
4. **`MYSQL_USER` gave the app account ALL privileges** and nothing created `DB_MIGRATION_USER`. Now `MYSQL_USER` is the migration account; the runtime account has per-table DML and the ledger and audit tables are insert-only.
5. **Root password in the healthcheck command line** (visible in `ps`/inspect). Removed.
6. **Redis password in the command line.** Now passed through the environment.
7. **No `client_max_body_size`**: product CSV/XLSX imports would fail with 413 above 1 MB.
8. **API block duplicated Helmet's headers** (two HSTS, two CSP). Headers file now only on the static app.
9. **Unknown host / direct-IP requests** were served the SPA. Now the TLS handshake is refused.
10. **No network separation**: MySQL, Redis and the AI service now sit on an internal network with no outbound internet.
11. **Dockerfile.prod shipped compiler toolchain and a MariaDB client** in the runtime image. Now multi-stage.
12. **Port 80 no longer published**; 443 bound to IPv4 only (IPv6 through docker-proxy hides client addresses).

## Environment variable names

`.env.prod` (chmod 600): `DB_NAME`, `DB_ROOT_PASSWORD`, `DB_MIGRATION_USER`, `DB_MIGRATION_PASS`,
`DB_USER`, `DB_PASSWORD`, `BACKUP_DB_USER`, `BACKUP_DB_PASSWORD`, `REDIS_PASSWORD`,
`JWT_PRIVATE_KEY`, `JWT_PUBLIC_KEY` (single line, literal `\n`), `ENCRYPTION_SECRET`,
`FRONTEND_URL=https://app.zabione.com`, `PUBLIC_API_URL=https://api.zabione.com`,
`VITE_API_URL=https://api.zabione.com`, `VITE_PUBLIC_APP_URL=https://app.zabione.com`,
`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`
(`Zabi One <noreply@notify.zabione.com>`), `SENTRY_DSN`, `VITE_SENTRY_DSN`, `MPESA_*`.
Passwords: 24+ characters of `[A-Za-z0-9_-]` for the DB accounts (the grants script enforces it).

`.env.backup` (chmod 600, backup-scheduler only): the R2 endpoint, bucket, access keys and the
backup encryption key. Use the exact names `scripts/backup-db.js` reads; do not guess.

## Bring-up order on the droplet

```bash
mkdir certs   # origin.crt + origin.key from Cloudflare (SSL/TLS > Origin Server), owned by root, key chmod 600
docker compose -f docker-compose.prod.yml --env-file .env.prod build
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d mysql redis
docker compose -f docker-compose.prod.yml --env-file .env.prod up -d       # migrate -> grants -> everything else
docker compose -f docker-compose.prod.yml --env-file .env.prod logs db-grants backend-migrate
```

The first `up` for a fresh database runs 123 migrations (about 4 minutes on the rehearsal machine).

## Must be checked in the rehearsal (could not be run where these files were written)

1. `docker compose config` and `docker compose build` (nginx `-t` runs inside the frontend build).
2. `frontend/nginx/cloudflare-real-ip.conf` contains `real_ip_header CF-Connecting-IP;`
   (only its first 20 lines were reviewed). Refresh the ranges with `scripts/update-cloudflare-ips.sh`.
3. nginx starts with `cap_drop: ALL` (if not, report it and remove the caps lines to isolate).
4. Backend, `ai-service` and `backup-scheduler` start with `cap_drop: ALL`; the AI Dockerfile runs as non-root on 8000.
5. `CREDIT_LEDGER_GRANT_CHECK_MODE=enforce` passes against the per-table grants.
6. Nothing in `backend/src` shells out to a MySQL client (it is no longer in the image).
7. Backup account is sufficient for `mysqldump --single-transaction --no-tablespaces`
   (if `--routines` fails, review adding `SHOW_ROUTINE`).
8. `PlatformAuditLogs` is never updated or deleted by the app (grep, including schedulers and purge jobs).
9. Client IP end to end: simulate a Cloudflare source in the rehearsal and confirm `req.ip` and
   `PlatformAuditLog.ip` are the simulated client; confirm spoofed headers from other sources are ignored.
10. A sale, a credit sale and a refund through the proxy.

## Server-side items (not in these files)

- DigitalOcean **Cloud Firewall** (applies before Docker): allow 443 from Cloudflare ranges only, SSH from your IP only.
- Cloudflare: SSL mode **Full (strict)**, "Always use HTTPS", Authenticated Origin Pulls (optional), WAF skip rule for M-Pesa callback paths.
- Do NOT add AAAA records (the origin listens on IPv4 only in this setup).
- Weekly droplet backups on, plus the R2 dump, plus a restore drill before go-live.
