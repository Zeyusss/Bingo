# order-service

Checkout, payments, orders and order analytics.

Runs on port `6004` by default (set `PORT` to change it). Requests normally come through the API gateway.

## Layout

```
src/
  main.ts            express setup and server start
  routes/            route definitions, one file per area
  controllers/order/   handlers grouped by resource
  utils/ middleware/ jobs/   only where the service needs them
```

Controllers are split by resource: checkout, payment, orders, analytics. Each file in `controllers/order/` exports its handlers, and `index.ts` re-exports all of them. Helpers used by more than one file live in `shared.ts`.

## Shared code

Cross service code comes from `packages/` (`error-handler`, `middleware`, `libs`, `mail`). Keep anything only this service uses inside this folder.

## Commands

```
npx nx serve @auth-service/order-service
npx nx build @auth-service/order-service
npm run test:unit
```
