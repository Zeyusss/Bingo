# product-service

Products, categories, search, discounts, reviews, cart, wishlist and the abandoned cart reminder job.

Runs on port `6002` by default (set `PORT` to change it). Requests normally come through the API gateway.

## Layout

```
src/
  main.ts            express setup and server start
  routes/            route definitions, one file per area
  controllers/product/   handlers grouped by resource
  utils/ middleware/ jobs/   only where the service needs them
```

Controllers are split by resource: products, listings, categories, discounts, home, images, reviews, search. Each file in `controllers/product/` exports its handlers, and `index.ts` re-exports all of them. Helpers used by more than one file live in `shared.ts`.

## Shared code

Cross service code comes from `packages/` (`error-handler`, `middleware`, `libs`, `mail`). Keep anything only this service uses inside this folder.

## Commands

```
npx nx serve @auth-service/product-service
npx nx build @auth-service/product-service
npm run test:unit
```
