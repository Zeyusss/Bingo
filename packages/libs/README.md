# libs

Clients and infrastructure shared by the services.

- `prisma` - one PrismaClient for the workspace.
- `redis` - the shared Redis client.
- `imagekit` - configured ImageKit client for uploads.
- `kafka` - Kafka factory; optional, `KAFKA_ENABLED=false` runs without it.
- `logs` - structured logger with secret redaction.
- `validation` - zod helpers, rich-HTML sanitizing, base64 image checks, `requireEnv` startup validation.
- `auth` - cookie options for the auth cookies.
- `job-runs` - bookkeeping for scheduled jobs.
