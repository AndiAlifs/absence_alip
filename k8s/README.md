# Kubernetes Deployment Guide (K3s — Staging & Production)

Plain Kubernetes YAML manifests for deploying **NYAMPE (`absence_alip`)** into two isolated namespaces on your K3s VPS (`43.156.154.65`):

| Environment | Directory | Namespace | Images | Replicas | MySQL PVC | `ENABLE_SEED` | URL |
|---|---|---|---|---|---|---|---|
| **Staging** | `k8s/staging/` | `attendance-staging` | `andyalyf/nyampe-*:latest` | 1 / 1 | `5Gi` | `true` | `http://staging-attendance.43.156.154.65.nip.io` |
| **Prod** | `k8s/prod/` | `attendance-prod` | `andyalyf/nyampe-*:v1.0.0` | 1 / 1 | `10Gi` | `false` | `https://absenhandayani.aleep.my.id` |

---

## 1. Copy Manifests to Your K3s VPS

From Git Bash on your Windows PC (or `git pull` on the VPS):

```bash
scp -r c:/projects/absence_alip/k8s ubuntu@43.156.154.65:~/nyampe-k8s
```

---

## 2. Deploy Staging First (`attendance-staging`)

Run on your K3s VPS (`ubuntu@43.156.154.65`):

```bash
cd ~/nyampe-k8s/staging

sudo kubectl apply -f 00-namespace.yaml
sudo kubectl apply -f 01-configmap.yaml

# Create staging secret (never commit real secrets)
sudo kubectl -n attendance-staging create secret generic attendance-secret \
  --from-literal=DB_USER=attendance_staging \
  --from-literal=DB_PASSWORD="$(openssl rand -base64 24)" \
  --from-literal=MYSQL_ROOT_PASSWORD="$(openssl rand -base64 24)" \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)"

sudo kubectl apply -f 03-mysql.yaml
sudo kubectl apply -f 04-backend.yaml
sudo kubectl apply -f 05-frontend.yaml
sudo kubectl apply -f 06-ingress.yaml
```

Verify staging rollout:

```bash
sudo kubectl -n attendance-staging rollout status statefulset/mysql
sudo kubectl -n attendance-staging rollout status deployment/backend
sudo kubectl -n attendance-staging rollout status deployment/frontend
sudo kubectl -n attendance-staging get pods,svc,ingress

# Smoke test staging Ingress from the VPS
curl -i -H "Host: staging-attendance.43.156.154.65.nip.io" http://127.0.0.1/api/health
```

Open **`http://staging-attendance.43.156.154.65.nip.io`** in your browser to test (demo logins seeded automatically: `admin`/`admin`, `instructor1`/`instructor1`, `karyawan1`/`karyawan1`).

---

## 3. Deploy Production (`attendance-prod`)

Once staging is verified:

```bash
cd ~/nyampe-k8s/prod

sudo kubectl apply -f 00-namespace.yaml
sudo kubectl apply -f 01-configmap.yaml

# Create independent production secret
sudo kubectl -n attendance-prod create secret generic attendance-secret \
  --from-literal=DB_USER=attendance_prod \
  --from-literal=DB_PASSWORD="$(openssl rand -base64 24)" \
  --from-literal=MYSQL_ROOT_PASSWORD="$(openssl rand -base64 24)" \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)"

sudo kubectl apply -f 03-mysql.yaml
sudo kubectl apply -f 04-backend.yaml
sudo kubectl apply -f 05-frontend.yaml
sudo kubectl apply -f 06-ingress.yaml
```

Verify prod rollout:

```bash
sudo kubectl -n attendance-prod rollout status statefulset/mysql
sudo kubectl -n attendance-prod rollout status deployment/backend
sudo kubectl -n attendance-prod rollout status deployment/frontend
sudo kubectl -n attendance-prod get pods,svc,ingress

# Smoke test prod Ingress from the VPS
curl -i https://absenhandayani.aleep.my.id/api/health
```

Open **`https://absenhandayani.aleep.my.id`** in your browser.

### Optional One-Time Initial Seed on Prod

`ENABLE_SEED` defaults to `"false"` on prod so restarts never overwrite data or recreate demo accounts. If you want to seed the initial offices and admin accounts once on a fresh database:

```bash
sudo kubectl -n attendance-prod set env deployment/backend ENABLE_SEED=true
sudo kubectl -n attendance-prod rollout status deployment/backend
# Immediately disable seeding afterward!
sudo kubectl -n attendance-prod set env deployment/backend ENABLE_SEED=false
```

> **Security**: Immediately change default passwords after first login.

---

## 4. Enable HTTPS Later (Required for Browser Geolocation)

Browser HTML5 Geolocation is blocked on plain HTTP outside `localhost`. Prod (`https://absenhandayani.aleep.my.id`) uses `cert-manager` + Let's Encrypt (`letsencrypt-prod`); staging can also enable TLS on `staging-attendance.43.156.154.65.nip.io`:

```bash
# 1. Install cert-manager once per cluster
sudo kubectl apply -f https://github.com/cert-manager/cert-manager/releases/latest/download/cert-manager.yaml

# 2. Copy k8s/cluster-issuer.example.yaml, set your real email, and apply
sudo kubectl apply -f ~/nyampe-k8s/cluster-issuer.yaml
```

Then uncomment the `cert-manager.io/cluster-issuer` annotation and `tls:` section in `k8s/staging/06-ingress.yaml` and/or `k8s/prod/06-ingress.yaml` and re-apply.

---

## 5. Release & Promotion Workflow (Staging → Prod)

```bash
# 1. Build & push new release tags from your dev machine
docker build -t andyalyf/nyampe-backend:v1.1.0 -t andyalyf/nyampe-backend:latest ./backend
docker build -t andyalyf/nyampe-frontend:v1.1.0 -t andyalyf/nyampe-frontend:latest ./frontend
docker push andyalyf/nyampe-backend:v1.1.0 && docker push andyalyf/nyampe-backend:latest
docker push andyalyf/nyampe-frontend:v1.1.0 && docker push andyalyf/nyampe-frontend:latest

# 2. Roll out to staging first (pulls :latest)
sudo kubectl -n attendance-staging rollout restart deployment/backend deployment/frontend

# 3. After verifying staging, promote pinned version to prod
sudo kubectl -n attendance-prod set image deployment/backend backend=andyalyf/nyampe-backend:v1.1.0
sudo kubectl -n attendance-prod set image deployment/frontend frontend=andyalyf/nyampe-frontend:v1.1.0
```

## 6. Useful Operations

```bash
# View backend logs
sudo kubectl -n attendance-staging logs -l app.kubernetes.io/name=backend -f
sudo kubectl -n attendance-prod logs -l app.kubernetes.io/name=backend -f

# Database backup (prod)
sudo kubectl -n attendance-prod exec statefulset/mysql -- \
  sh -c 'mariadb-dump -u root -p"$MARIADB_ROOT_PASSWORD" attendance_db' > prod-backup.sql
```

---

## Troubleshooting & Lessons Learned

See [LESSONS_LEARNED.md](./LESSONS_LEARNED.md) for documented VPS/K3s gotchas (including the Ubuntu 26.04 / Linux 7.0 AppArmor `cri-containerd.apparmor.d//&unconfined` signal-blocking fix).

---

## CI/CD with GitHub Actions

Four workflows live under `.github/workflows/`:

| Workflow | Trigger | What It Does |
|---|---|---|
| `ci.yml` | Every PR & push to `main` | Runs `go vet`, `go test -race`, `go build`, Angular prod build, and `kubeconform -strict` in parallel |
| `deploy-staging.yml` | Push to `main` (`backend/`, `frontend/`, `k8s/staging/`) or manual | Runs CI → builds/pushes `sha-<commit>` & `:latest` → deploys to `attendance-staging` (respects paused `replicas=0` unless `wake_if_paused=true`) |
| `deploy-prod.yml` | Push tag `v*` (e.g. `v1.0.1`) or manual | Runs CI → builds/pushes pinned `vX.Y.Z` → deploys to `attendance-prod` → verifies `https://absenhandayani.aleep.my.id/api/health` (auto-rolls back on failure) |
| `rollback.yml` | Manual (`workflow_dispatch`) | Rolls back `prod` or `staging` to previous revision or a specific tag |

### One-Time Setup

1. **Generate a dedicated SSH deploy key** (on your VPS or PC):
   ```bash
   ssh-keygen -t ed25519 -C "github-actions-nyampe" -f ~/.ssh/nyampe_deploy -N ""
   # Add public key to VPS ~/.ssh/authorized_keys (for ubuntu or root)
   cat ~/.ssh/nyampe_deploy.pub >> ~/.ssh/authorized_keys
   # Print private key to paste into GitHub Secret VPS_SSH_KEY
   cat ~/.ssh/nyampe_deploy
   ```
2. **Create a Docker Hub Access Token**:
   - Docker Hub → Account Settings → Personal Access Tokens → Generate New Token (`Read & Write`).
3. **Add 5 GitHub Repository Secrets** (`Settings → Secrets and variables → Actions → New repository secret`):
   - `DOCKERHUB_USERNAME` = `andyalyf`
   - `DOCKERHUB_TOKEN` = *(token from step 2)*
   - `VPS_HOST` = `43.156.154.65`
   - `VPS_USER` = `ubuntu` *(or `root`)*
   - `VPS_SSH_KEY` = *(full private key contents including `-----BEGIN OPENSSH PRIVATE KEY-----`)*
4. **Release to Production**:
   ```bash
   git tag v1.0.1
   git push origin v1.0.1
   ```
   *(Or click **Actions → Deploy Production → Run workflow** in GitHub.)*
