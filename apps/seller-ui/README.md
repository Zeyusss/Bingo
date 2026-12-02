# seller-ui

Seller dashboard: shop profile, products, events, orders, discounts and verification. Next.js app, talks to the backend only through the API gateway.

## Layout

```
src/
  app/ pages (App Router)
  configs/ context/ hooks/ shared/ utils/ styles/
public/    static files
```

Shared UI pieces (button, input, modal, table, logo and the product form widgets) live in `packages/ui`, imported as `packages/ui`. Keep anything only this app uses under `src/`.

## Environment

Copy `.env.example` to `.env` and fill the values.

## Commands

```
npx nx dev @auth-service/seller-ui
npx nx build @auth-service/seller-ui
```
