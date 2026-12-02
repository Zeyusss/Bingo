# chatting-service

Chat between users and sellers over WebSocket, with messages saved through a Kafka consumer.

Default port `6006`.

## Layout

```
src/
  main.ts               express and websocket startup
  websocket.ts          socket server
  chat-message.consumer.ts   Kafka consumer that stores messages
  routes/ controllers/
```

Shared code (Kafka client, Redis, Prisma, middleware) comes from `packages/`.

## Commands

```
npx nx serve @auth-service/chatting-service
npx nx build @auth-service/chatting-service
```
