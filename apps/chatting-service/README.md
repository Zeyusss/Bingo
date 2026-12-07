# chatting-service

Chat between users and sellers over WebSocket. The socket stores each message itself and then publishes it to Kafka; the consumer in `chat-message.consumer.ts` writes the row for a message that reached the topic without that store, and counts the badge for a row it wrote itself.

Kafka is optional, and running without it is a decision: the service refuses to start when `KAFKA_API_KEY` is unset and `KAFKA_ENABLED` is not `false`, because that deployment has neither a broker nor a decision. Set `KAFKA_ENABLED=false` to run without Kafka on purpose.

Default port `6006`.

## Layout

```
src/
  main.ts               express and websocket startup
  websocket.ts          socket server
  chat-message.consumer.ts   Kafka consumer: the row for a message that reached the topic without the socket's own store
  routes/ controllers/
```

Shared code (Kafka client, Redis, Prisma, middleware) comes from `packages/`.

## Commands

```
npx nx serve @auth-service/chatting-service
npx nx build @auth-service/chatting-service
```
