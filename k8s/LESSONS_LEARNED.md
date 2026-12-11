# Kubernetes & VPS Deployment Lessons Learned

Field notes from deploying **NYAMPE (`absence_alip`)** onto a self-hosted **K3s** VPS (Tencent Cloud Lighthouse, Ubuntu 26.04, Linux Kernel `7.0.0-43-generic`, `43.156.154.65`).

---

## 1. Ubuntu 26.04 (Linux 7.0) + K3s AppArmor Blocking Intra-Container Signals

### Symptom
- `mysql:8.0` hung indefinitely during `mysqld --initialize-insecure` right after printing `root@localhost is created with an empty password !`, with threads parked in `do_sigtimedwait` and `futex_do_wait` (`0%` CPU, frozen `write_bytes`).
- `mariadb:11.4` hung at the exact same bootstrap shutdown stage and printed the telling message:
  ```text
  [Warning] Signal handler thread did not exit in a timely manner. Continuing to wait for it to stop..
  ```
- Host `dmesg` showed repeated audit lines:
  ```text
  apparmor="AUDIT" operation="change_onexec" info="change_profile unprivileged unconfined converted to stacking"
  profile="unconfined" target="cri-containerd.apparmor.d//&unconfined"
  ```

### Root Cause
Ubuntu 26.04 enables `kernel.apparmor_restrict_unprivileged_unconfined=1` by default. When `runc`/containerd applies K3s's default AppArmor profile (`cri-containerd.apparmor.d`), the kernel converts it into a **stacked profile** (`cri-containerd.apparmor.d//&unconfined`). Older containerd AppArmor templates only allow peer signals (`SIGTERM`, `SIGUSR1`, internal thread signals) to exact `cri-containerd.apparmor.d` peers — not the stacked label — so AppArmor silently blocks database bootstrap shutdown signals (upstream containerd `#14485` / `#14487`).

### Fix
- **Host-wide fix on the K3s node** (fixes all pods on the node until K3s upgrades containerd with the `#14485` patch):
  ```bash
  echo 'kernel.apparmor_restrict_unprivileged_unconfined = 0' | sudo tee /etc/sysctl.d/99-apparmor-unconfined.conf
  sudo sysctl --system
  ```
  Then recreate the stuck pod (and wipe the half-initialized PVC if DB init had been interrupted).
- **Alternative pod-scoped fix** (if you cannot modify host `sysctl`, Kubernetes 1.30+):
  ```yaml
  spec:
    securityContext:
      appArmorProfile:
        type: Unconfined
  ```

---

## 2. Database Container: Non-Root (`999:999`) + `mariadb:11.4` LTS

### Symptom
- Running `mysql:8.0` as `root` caused `gosu` (inside `docker-entrypoint.sh`) to spin at 100% of the pod's CPU limit (`50%` of 1 core = `500m`) right after logging `Switching to dedicated user 'mysql'`, never launching `mysqld`.

### Root Cause & Fix
- Containerd's high default `RLIMIT_NOFILE` (`1073741816`) can cause `gosu` to stall while switching UIDs.
- Setting Kubernetes `securityContext` directly to the database UID/GID (`fsGroup: 999`, `runAsUser: 999`, `runAsGroup: 999`, `runAsNonRoot: true`) causes `docker-entrypoint.sh` to skip `gosu` completely.
- Switching from `mysql:8.0` (`el9`) to **`mariadb:11.4`** (LTS, Ubuntu-based) cut cold initialization time down to **~10 seconds**, reduced memory footprint by ~50%, provided official `healthcheck.sh --connect --innodb_initialized` probes, and remained 100% drop-in compatible with Go `gorm.io/driver/mysql` (keeping the Service name `mysql` unchanged).

---

## 3. Kubernetes `StatefulSet` Updates on Stuck (`0/1`) Pods & Partial PVCs

### Lesson
- Running `kubectl apply -f 03-mysql.yaml` updates the `StatefulSet` template, but Kubernetes will **not** replace an existing NotReady (`0/1`) `mysql-0` pod until the pod is explicitly deleted (`kubectl delete pod mysql-0`).
- If a database pod was killed mid-initialization (or switched between MySQL 8.0 and MariaDB 11.4), `/var/lib/mysql` on the PVC contains incompatible or partial files. Delete the StatefulSet and PVC cleanly before re-applying:
  ```bash
  kubectl -n <namespace> delete statefulset mysql --ignore-not-found
  kubectl -n <namespace> delete pvc mysql-data-mysql-0 --ignore-not-found
  kubectl apply -f 03-mysql.yaml
  ```

---

## 4. Container & Kubernetes Hardening Gotchas

- **Numeric UID in Dockerfiles**: When Kubernetes sets `securityContext.runAsNonRoot: true`, kubelet rejects images with a named `USER app` unless a numeric `runAsUser` is set. Always use numeric `USER 10001:10001` in `backend/Dockerfile` alongside `runAsUser: 10001`.
- **Timezone (`tzdata`)**: The backend DSN uses `loc=Local` and attendance/lateness calculations rely on `time.Now()`. Alpine runtime images must install `tzdata` and set `TZ=Asia/Makassar` (or `Asia/Jakarta` / `Asia/Jayapura`).
- **Seeding in production**: `backend/main.go` originally ran `seed.RunAll()` unconditionally on boot. Gate seeding behind `ENABLE_SEED` (default `false` when `GIN_MODE=release`) so production pods never recreate weak demo accounts or random attendance records on restart/scale-out.
- **Health probes & startup retries**: Always expose `/healthz` (liveness) and `/readyz` (DB ping readiness), add bounded DB connect retries on startup, and implement graceful `SIGTERM` shutdown.

---

## 5. Staging & Prod Coexistence on One K3s VPS IP

- **Ingress routing without conflicts**: Staging uses `staging-attendance.43.156.154.65.nip.io` and prod uses `https://absenhandayani.aleep.my.id` (with `cert-manager` Let's Encrypt TLS). Both route `/api` → `backend:8080` and `/` → `frontend:80` on the same origin without CORS issues.
- **HTTPS required for Geolocation**: Mobile and desktop browsers block HTML5 Geolocation on plain `http://<IP>` (except `localhost`). Enable `cert-manager` + TLS (using a real domain or `<name>.<IP>.nip.io`) before testing GPS clock-in/clock-out in production.
- **Local Docker testing**: Because Angular production uses relative `/api`, standalone `docker run` containers won't proxy `/api` from frontend to backend and won't group in Docker Desktop. Use `docker compose up -d` ([docker-compose.yml](../docker-compose.yml) + [deployment/local-gateway.conf](../deployment/local-gateway.conf)) on non-conflicting host ports (`8090` gateway / `8091` backend).

---

## 6. Editor Buffer Caveat During Agent Edits

- Keep files closed (or reload from disk) when letting an agent edit manifests/code; an open IDE tab with an older buffer can silently overwrite recent disk edits on save/focus (happened once each to `backend/main.go` and `k8s/staging/03-mysql.yaml`).

---

## 7. HTTPS & Cloud Firewall (`cert-manager` + Tencent Cloud Lighthouse)

- **Symptom**: `https://absenhandayani.aleep.my.id` failed with `ERR_TIMED_OUT` even though `kubectl -n attendance-prod get certificate` showed `attendance-prod-tls` `READY: True` and Ubuntu `ufw` was `inactive`.
- **Root Cause**: Let's Encrypt HTTP-01 validation only requires TCP port `80`, so the certificate issued cleanly while **TCP port `443`** was still closed in the Tencent Cloud Lighthouse Firewall.
- **Fix**: Open **TCP `443` (HTTPS)** in Lighthouse Console → Firewall alongside `80`.
- **Adding future subdomains (`*.aleep.my.id`)**: `cert-manager` and `ClusterIssuer/letsencrypt-prod` are already installed cluster-wide. Any new app only needs a Hostinger DNS `A` record pointing to `43.156.154.65`, its own namespace, and an `Ingress` with `cert-manager.io/cluster-issuer: "letsencrypt-prod"`.

---

## 8. MySQL 8.0 → MariaDB 11.4 Database Migration Lessons

Migrated live production data from the old VPS (`43.163.107.154`, MySQL `8.0.45`) to K3s `attendance-prod` (`mariadb:11.4`).

### Key Gotchas
1. **Incompatible MySQL 8.0 Collation**: All old tables used `utf8mb4_0900_ai_ci`, which MariaDB 11.4 rejects (`Unknown collation`). Always sanitize the SQL dump before import:
   ```bash
   sed -e 's/utf8mb4_0900_ai_ci/utf8mb4_unicode_ci/g' \
       -e 's/utf8mb4_0900_as_cs/utf8mb4_bin/g' \
       old_raw.sql > old_clean.sql
   ```
2. **Prefer `Dump database` + CLI `mariadb` import over DBeaver JDBC Data Transfer**:
   - DBeaver's cross-engine JDBC Data Transfer (`MySQL 8 → MariaDB 11`) silently rolled back 8 of 9 tables on `Duplicate entry '1'` when `Truncate before load` was off, queued slow connections when `Open new connection(s)` was on, and hit `Connection reset` on idle sockets.
   - Using DBeaver **Tools → Dump database** (`--single-transaction --no-tablespaces --set-gtid-purged=OFF`) → `scp` → `sed` → `kubectl exec -i statefulset/mysql -- mariadb ... < old_clean.sql` migrated all 9 tables in ~2 seconds with zero errors.
3. **`SET GLOBAL` vs `SET SESSION foreign_key_checks`**: Setting `GLOBAL` only applies to *new* connections, not an already-open SQL tab. Always set `SET SESSION foreign_key_checks = 0;` in the active session if truncating FK-referenced tables manually.
4. **Always dry-run on `attendance-staging` first** (with `ENABLE_SEED=false` and `backend` scaled to `0` during import), verify exact row/ID/checksum/timestamp parity across all 9 tables, then repeat on `attendance-prod`.
5. **Cleanup**: Delete temporary `/tmp/*.sql` dumps, delete temporary `mysql-nodeport` Services, and close any temporary DB ports (`30306`/`30307`) in Lighthouse Firewall right after migration.

### Verified Migration Parity (Dec 11, 2026)
- `users`: 20 (`id 1..25`), `office_locations`: 8 (`2450.00`), `manager_offices`: 8 (`54.00`), `attendances`: 1,843 (`id 1..1896`, `checksum 100495.44`, latest `2026-12-11 16:45:17.307`), `leave_requests`: 1 (`id 3`), `students`: 4 (`66.47`), `student_sessions`: 9 (`1.53`), `learning_plans`: 25 (`609.00`), `system_settings`: 2 — **100% exact match**.

---

## 9. VPS Capacity Baseline & Operations (`VM-0-6-ubuntu`)

- **Specs**: `4 vCPU` / `7.5 GiB RAM` (+ `2 GiB` swap) / `177 GiB` disk (`~158 GiB` free).
- **NYAMPE Live Footprint**: MariaDB `~90 MiB` + Go backend `~6 MiB` + Nginx frontend `~4 MiB` ≈ **`~100–110 MiB` RAM per environment** (`replicas: 1`).
- **Node Budget (after `prod` scaled to `1/1`, with Prometheus/Grafana + cert-manager running)**:
  - Actual usage: `~3–6%` CPU, `~3.85 GiB` (`50%`) RAM.
  - Kubernetes Requests: `725m` (`18%`) CPU, `1,204 MiB` (`15%`) RAM — comfortable headroom for 8–12 more lightweight apps.
- **Pause staging anytime** (frees 100% of staging CPU/RAM requests while keeping its `5Gi` PVC):
  ```bash
  kubectl -n attendance-staging scale deployment/backend deployment/frontend statefulset/mysql --replicas=0
  ```

---

## 10. Current Live Deployment Summary

| Environment | Namespace | URL | Replicas | Images | DB |
|---|---|---|---|---|---|
| **Production** | `attendance-prod` | `https://absenhandayani.aleep.my.id` (Let's Encrypt TLS) | `1` each | `andyalyf/nyampe-*:v1.0.0` | `mariadb:11.4` (`10Gi` PVC, migrated prod data) |
| **Staging** | `attendance-staging` | `http://staging-attendance.43.156.154.65.nip.io` | `1` each *(pauseable to `0`)* | `andyalyf/nyampe-*:latest` | `mariadb:11.4` (`5Gi` PVC) |
| **Local Dev** | Docker Compose | `http://localhost:8090` (gateway), `:8091` (backend) | `1` each | local build | `mysql:8.0` volume |
