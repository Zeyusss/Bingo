# seller-service

Seller shops: shop details, products, events, reviews, follows, notifications, analytics and verification.

Runs on port `6003` by default (set `PORT` to change it). Requests normally come through the API gateway.

## Layout

```
src/
  main.ts            express setup and server start
  routes/            route definitions, one file per area
  controllers/seller/   handlers grouped by resource
  utils/ middleware/ jobs/   only where the service needs them
```

Controllers are split by resource: shop, products, events, reviews, follows, images, notifications, analytics, verification. Each file in `controllers/seller/` exports its handlers, and `index.ts` re-exports all of them. Helpers used by more than one file live in `shared.ts`.

## Shared code

Cross service code comes from `packages/` (`error-handler`, `middleware`, `libs`, `mail`). Keep anything only this service uses inside this folder.

## Commands

```
npx nx serve @auth-service/seller-service
npx nx build @auth-service/seller-service
npm run test:unit
```
