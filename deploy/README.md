# Deployment Options

dotdo runs natively on Cloudflare Workers with Durable Objects, but also supports stateless deployment to other platforms via JWT-authorized Iceberg state storage.

## Quick Comparison

| Platform | Cold Start | State | Best For |
|----------|------------|-------|----------|
| **Cloudflare Workers** | 0ms | Native DO + SQLite | Production (native) |
| **Docker** | N/A | JWT + R2/MinIO | Self-hosted, dev |
| **Kubernetes** | ~1s | JWT + S3 | Enterprise, hybrid |
| **fly.io** | ~300ms | JWT + R2 | Global edge, cost-effective |
| **Vercel Edge** | ~500ms | JWT + R2 | Jamstack, existing Vercel |
| **Render** | ~500ms | JWT + R2 | Simple PaaS deployment |
| **Railway** | ~500ms | JWT + R2 | Developer-friendly PaaS |

## Architecture

All non-Cloudflare deployments follow the same stateless pattern with JWT-authorized storage:

```
User runs: do login
       ↓
oauth.do → JWT { org_id, tenant_id, storage_claims }
       ↓
JWT authorizes R2 path: r2://{bucket}/{org}/{tenant}/do/{id}/
       ↓
DO Cold Start (any platform)
       ↓
Load snapshot from Iceberg → In-memory SQLite
       ↓
Run DO, periodically checkpoint to Iceberg
```

### State Management

- **JWT Authorization**: Users run `do login` to authenticate via oauth.do/WorkOS. The JWT contains storage claims that authorize R2 access.
- **No separate database credentials**: The JWT authorizes R2 path-scoped access. No separate database tokens needed.
- **Iceberg format**: DO state is stored in Iceberg format on R2/S3, enabling analytics and time-travel queries.
- **ConsistencyGuard**: Fencing tokens ensure single-writer semantics per DO ID.

### Authentication Flow

```bash
# 1. Login to get JWT (opens browser)
do login

# 2. JWT stored locally (~/.dotdo/jwt)
# Contains: org_id, tenant_id, storage_claims

# 3. Deploy with JWT
fly deploy                    # JWT read from environment
docker-compose up             # JWT passed as env var
kubectl apply -f deployment   # JWT in secret
```

## Storage Options

### Object Storage

| Provider | Protocol | Use Case |
|----------|----------|----------|
| Cloudflare R2 | S3-compatible | Production (native integration) |
| AWS S3 | S3 | Enterprise, existing AWS |
| MinIO | S3-compatible | Self-hosted, development |
| Tigris | S3-compatible | fly.io native |

### Iceberg Support

dotdo uses [Apache Iceberg](https://iceberg.apache.org/) format for analytics-ready data:

```
R2/S3 Bucket
├── metadata/
│   └── v1.metadata.json
├── manifests/
│   ├── manifest-list.avro
│   └── manifest-*.avro
└── data/
    └── ns=payments.do/type=Event/
        └── data-*.parquet
```

**Benefits:**
- Point lookups: 50-150ms (direct Iceberg navigation)
- Analytics: Full SQL via R2 SQL, DuckDB, or Spark
- Time travel: Query historical snapshots
- Schema evolution: Add columns without rewriting data

**Implementation:** See `db/iceberg/` for direct navigation and `db/compat/sql/duckdb-wasm/iceberg/` for DuckDB integration.

## Platform Guides

### [Docker](./docker/)

Self-hosted deployment with Docker Compose. Includes:
- Multi-stage production builds
- Local MinIO for R2-compatible storage
- Traefik reverse proxy with TLS
- Docker Swarm support

```bash
# Login first to get JWT
do login

# Then start services
cd deploy/docker
docker-compose up
```

### [Kubernetes / Helm](./helm/dotdo/)

Production-grade Kubernetes deployment:
- Horizontal Pod Autoscaling (2-100 replicas)
- Linkerd service mesh with mTLS
- Consistent hash routing for DO affinity
- Prometheus metrics + ServiceMonitor
- Pod disruption budgets

```bash
# Login first
do login

# Install with JWT from secret
helm install dotdo ./deploy/helm/dotdo \
  --set workos.authDomain=your-auth-domain.workos.com \
  --set secrets.jwtToken=$(cat ~/.dotdo/jwt)
```

### [fly.io](./fly/)

Global edge deployment with automatic scaling:
- 30+ regions worldwide
- ~300ms cold starts
- Auto-stop/start for cost efficiency
- Multi-region with `fly scale count`

```bash
# Login first
do login

# Set secrets and deploy
cd deploy/fly
fly launch --no-deploy
fly secrets set WORKOS_AUTH_DOMAIN=your-auth-domain.workos.com
fly secrets set JWT_TOKEN=$(cat ~/.dotdo/jwt)
fly deploy
```

### [Vercel Edge](./vercel/)

Edge functions with JWT-authorized storage:
- ~500ms cold starts
- ConsistencyGuard for single-writer guarantees
- Middleware support (CORS, auth, rate limiting)
- Path and header-based DO routing

```typescript
import { edgeRouter } from 'dotdo/deploy/vercel'
export default edgeRouter({ classes: { Business, Agent } })
```

### [Render](./render/)

Simple PaaS deployment:
- Docker-based deployment
- Auto-scaling web services
- Environment variable management

```bash
# Login first
do login

# Deploy via Render dashboard or CLI
render deploy
```

### [Railway](./railway/)

Developer-friendly PaaS:
- Docker-based deployment
- Simple healthcheck configuration
- Environment management

```bash
# Login first
do login

# Deploy via Railway CLI
railway up
```

## Not Yet Implemented

| Platform | Status | Notes |
|----------|--------|-------|
| Bun | Not started | Native Bun runtime |
| AWS Lambda | Not started | Needs CDK/SAM adapter |
| Azure Functions | Not started | |
| GCP Cloud Run | Not started | |
| Deno Deploy | Not started | |

## Environment Variables

Common across all platforms:

| Variable | Required | Description |
|----------|----------|-------------|
| `WORKOS_AUTH_DOMAIN` | Yes | WorkOS auth domain for JWT validation |
| `JWT_TOKEN` | Yes* | JWT from `do login` (or from env) |
| `R2_ENDPOINT` | No | S3-compatible endpoint (for non-R2 storage) |
| `R2_BUCKET` | No | Bucket for Iceberg data |

*JWT_TOKEN can be provided via environment or read from `~/.dotdo/jwt`

## Choosing a Platform

**Use Cloudflare Workers when:**
- You want 0ms cold starts and native DO guarantees
- Your workload fits Workers limits (128MB memory, 30s CPU)
- You want the simplest deployment

**Use Docker/Kubernetes when:**
- You need self-hosted or on-prem deployment
- You have specific compliance requirements
- You need more memory/CPU than Workers provides

**Use fly.io when:**
- You want global edge deployment without Cloudflare
- Cost efficiency matters (pay-per-use)
- You need container flexibility with edge benefits

**Use Vercel Edge when:**
- You're already on Vercel
- Your app is primarily Jamstack/Next.js
- You want simple deployment with `vercel deploy`

**Use Render/Railway when:**
- You want simple PaaS deployment
- You prefer managed infrastructure
- You're prototyping or running smaller workloads

## Related

- [db/iceberg/](../db/iceberg/) - Direct Iceberg navigation
- [db/README.md](../db/README.md) - Database architecture
- [CLAUDE.md](../CLAUDE.md) - Development guide
