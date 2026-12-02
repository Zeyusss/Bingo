# api-gateway

Single entry point for the frontends. Proxies requests to the services and applies rate limits per route group.

Default port `8080`. Route to service map is in `src/main.ts` (admin 6005, order 6004, seller 6003, product 6002, recommendation 6007, chatting 6006, blog 6009, auth 6001).

## Layout

```
src/
  main.ts   proxy and rate limit setup
  libs/     gateway helpers
```

Shared code (Kafka client, Redis, Prisma, middleware) comes from `packages/`.

## Commands

```
npx nx serve @auth-service/api-gateway
npx nx build @auth-service/api-gateway
```
