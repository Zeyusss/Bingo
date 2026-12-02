# recommendation-service

Product recommendations for a user, based on recorded activity.

Default port `6007`.

## Layout

```
src/
  main.ts
  routes/ controllers/
  services/     activity lookup and recommendation logic
```

Shared code (Kafka client, Redis, Prisma, middleware) comes from `packages/`.

## Commands

```
npx nx serve @auth-service/recommendation-service
npx nx build @auth-service/recommendation-service
```
