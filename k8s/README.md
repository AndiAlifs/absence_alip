# Kubernetes Deployment Guide (K3s / kubeadm on VPS)

Plain Kubernetes manifests for deploying **NYAMPE (`absence_alip`)** — Angular 16 frontend, Go/Gin backend, and in-cluster MySQL 8.0 StatefulSet — to a self-hosted **K3s** or **kubeadm** cluster.

## Architecture

- **Namespace**: `attendance`
- **Ingress (`06-ingress.yaml`)**: Single HTTPS domain routing `/api` → `backend:8080` and `/` → `frontend:80` (same-origin, required for browser Geolocation over HTTPS).
- **Frontend (`05-frontend.yaml`)**: 2 replicas of unprivileged Nginx serving the Angular production bundle (`GET /healthz`).
- **Backend (`04-backend.yaml`)**: 2 replicas of the Go/Gin API (`GET /healthz`, `GET /readyz`, initContainer waiting for MySQL, graceful shutdown).
- **Database (`03-mysql.yaml`)**: MySQL `8.0` `StatefulSet` (1 replica) with a `10Gi` `PersistentVolumeClaim` (`utf8mb4_unicode_ci`).

---

## 1. Build & Distribute Container Images

Build both images from the repository root:

```bash
docker build -t nyampe-backend:v1.0.0 ./backend
docker build -t nyampe-frontend:v1.0.0 ./frontend
```

### Option A — Push to a Container Registry (Recommended)

```bash
# Example with GitHub Container Registry (GHCR) or Docker Hub
docker tag nyampe-backend:v1.0.0 ghcr.io/<your-user>/nyampe-backend:v1.0.0
docker tag nyampe-frontend:v1.0.0 ghcr.io/<your-user>/nyampe-frontend:v1.0.0

docker push ghcr.io/<your-user>/nyampe-backend:v1.0.0
docker push ghcr.io/<your-user>/nyampe-frontend:v1.0.0
```

Then update `image:` in `k8s/04-backend.yaml` and `k8s/05-frontend.yaml` (and uncomment `imagePullSecrets` if your registry is private).

### Option B — Direct Image Import on Single-Node K3s VPS (No Registry Needed)

```bash
# Save images locally and copy to VPS
docker save nyampe-backend:v1.0.0 -o nyampe-backend.tar
docker save nyampe-frontend:v1.0.0 -o nyampe-frontend.tar
scp nyampe-backend.tar nyampe-frontend.tar user@your-vps:/tmp/

# On the VPS, import into K3s containerd
sudo k3s ctr images import /tmp/nyampe-backend.tar
sudo k3s ctr images import /tmp/nyampe-frontend.tar
```

Make sure the image tags in `k8s/04-backend.yaml` and `k8s/05-frontend.yaml` match (with `imagePullPolicy: IfNotPresent`).

---

## 2. Configure Domain, Timezone & Secrets

1. **Update ConfigMap** (`k8s/01-configmap.yaml`):
   - Set `TZ` (`Asia/Makassar`, `Asia/Jakarta`, or `Asia/Jayapura`). Also update `default-time-zone` in `k8s/03-mysql.yaml` if changing timezone.
   - Set `CORS_ORIGINS` to your real domain (e.g., `https://attendance.yourdomain.com`).
2. **Update Ingress** (`k8s/06-ingress.yaml`):
   - Replace `attendance.example.com` with your real domain (DNS `A` record pointing to your VPS IP).
   - Keep `ingressClassName: traefik` for default K3s, or change to `nginx` for `ingress-nginx` on kubeadm.
3. **Create the Kubernetes Secret** (never commit `02-secret.yaml`):

```bash
kubectl apply -f k8s/00-namespace.yaml

kubectl -n attendance create secret generic attendance-secret \
  --from-literal=DB_USER=attendance_user \
  --from-literal=DB_PASSWORD="$(openssl rand -base64 24)" \
  --from-literal=MYSQL_ROOT_PASSWORD="$(openssl rand -base64 24)" \
  --from-literal=JWT_SECRET="$(openssl rand -hex 32)"
```

*(Alternatively, copy `k8s/02-secret.example.yaml` to `k8s/02-secret.yaml`, edit the values, and run `kubectl apply -f k8s/02-secret.yaml`.)*

---

## 3. Deploy to Kubernetes

```bash
kubectl apply -f k8s/00-namespace.yaml
kubectl apply -f k8s/01-configmap.yaml
# Ensure attendance-secret was created in step 2 before applying MySQL/Backend
kubectl apply -f k8s/03-mysql.yaml
kubectl apply -f k8s/04-backend.yaml
kubectl apply -f k8s/05-frontend.yaml
kubectl apply -f k8s/06-ingress.yaml
```

Watch rollout progress:

```bash
kubectl -n attendance get pods -w
kubectl -n attendance rollout status statefulset/mysql
kubectl -n attendance rollout status deployment/backend
kubectl -n attendance rollout status deployment/frontend
```

---

## 4. Enable HTTPS (Required for Geolocation)

Browser HTML5 Geolocation is blocked on plain HTTP outside `localhost`. Install `cert-manager` on your cluster:

```bash
kubectl apply -f https://github.com/cert-manager/cert-manager/releases/latest/download/cert-manager.yaml
```

Copy `k8s/07-cluster-issuer.example.yaml`, set your email (and `ingressClassName`), and apply it:

```bash
kubectl apply -f k8s/07-cluster-issuer.yaml
kubectl -n attendance describe certificate attendance-tls
```

---

## 5. Initial Data Seeding (Optional, One-Time Only)

`ENABLE_SEED` defaults to `"false"` in `01-configmap.yaml` so production restarts never overwrite or pollute data with demo accounts.

If you want to seed the initial offices and accounts on a brand-new database:

```bash
# Temporarily run a one-off pod with ENABLE_SEED=true
kubectl -n attendance set env deployment/backend ENABLE_SEED=true
kubectl -n attendance rollout status deployment/backend
# Immediately disable seeding afterward!
kubectl -n attendance set env deployment/backend ENABLE_SEED=false
```

> **Security**: Immediately change the default passwords (`admin`, `admin2`, `admin_kendari`, `instructor1`, etc.) after first login.

---

## 6. Useful Operations

```bash
# View backend logs
kubectl -n attendance logs -l app.kubernetes.io/name=backend -f

# Port-forward locally for debugging without Ingress
kubectl -n attendance port-forward svc/backend 8080:8080
kubectl -n attendance port-forward svc/frontend 8081:80

# MySQL backup
kubectl -n attendance exec statefulset/mysql -- sh -c 'MYSQL_PWD="$MYSQL_ROOT_PASSWORD" mysqldump -u root attendance_db' > backup.sql

# Rolling update after pushing a new image tag
kubectl -n attendance set image deployment/backend backend=ghcr.io/<your-user>/nyampe-backend:v1.0.1
kubectl -n attendance set image deployment/frontend frontend=ghcr.io/<your-user>/nyampe-frontend:v1.0.1
```
