# logger-service

Receives structured logs from the other services through Kafka and streams them to connected admin clients over WebSocket.

Default port `6008`.

## Layout

```
src/
  main.ts
  logger-consumer.ts   Kafka consumer for log messages
```

Shared code (Kafka client, Redis, Prisma, middleware) comes from `packages/`.

## Commands

```
npx nx serve @auth-service/logger-service
npx nx build @auth-service/logger-service
```
