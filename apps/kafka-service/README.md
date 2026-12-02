# kafka-service

Background worker. Reads the `users-events` topic and updates user and shop analytics. It has no HTTP routes.

No port, it only runs a consumer.

## Layout

```
src/
  main.ts       consumer setup
  services/     analytics updates
```

Shared code (Kafka client, Redis, Prisma, middleware) comes from `packages/`.

## Commands

```
npx nx serve @auth-service/kafka-service
npx nx build @auth-service/kafka-service
```
