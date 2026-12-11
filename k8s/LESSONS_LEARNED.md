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

- **Ingress routing without conflicts**: When deploying both `attendance-staging` and `attendance-prod` on a single VPS IP without a purchased domain yet, assign staging a specific `nip.io` host (`staging-attendance.43.156.154.65.nip.io`) and leave prod as the catch-all IP rule (`http://43.156.154.65`). Both route `/api` → `backend:8080` and `/` → `frontend:80` on the same origin without CORS issues.
- **HTTPS required for Geolocation**: Mobile and desktop browsers block HTML5 Geolocation on plain `http://<IP>` (except `localhost`). Enable `cert-manager` + TLS (using a real domain or `<name>.<IP>.nip.io`) before testing GPS clock-in/clock-out in production.
- **Local Docker testing**: Because Angular production uses relative `/api`, standalone `docker run` containers won't proxy `/api` from frontend to backend and won't group in Docker Desktop. Use `docker compose up -d` ([docker-compose.yml](../docker-compose.yml) + [deployment/local-gateway.conf](../deployment/local-gateway.conf)) on non-conflicting host ports (`8090` gateway / `8091` backend).

---

## 6. Editor Buffer Caveat During Agent Edits

- Keep files closed (or reload from disk) when letting an agent edit manifests/code; an open IDE tab with an older buffer can silently overwrite recent disk edits on save/focus (happened once each to `backend/main.go` and `k8s/staging/03-mysql.yaml`).
