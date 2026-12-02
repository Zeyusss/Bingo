# blog-service

Blog posts for the marketplace.

Default port `6009`.

## Layout

```
src/
  main.ts
  routes/        route definitions
  controllers/   handlers
```

Shared code (Kafka client, Redis, Prisma, middleware) comes from `packages/`.

## Commands

```
npx nx serve @auth-service/blog-service
npx nx build @auth-service/blog-service
```
