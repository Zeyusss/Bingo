# user-ui

The customer storefront: browsing, search, cart, wishlist, checkout, orders and account pages. Next.js app, talks to the backend only through the API gateway.

## Layout

```
src/
  app/ pages (App Router)
  actions/ services/ store/   data access and state
  context/ hooks/ shared/ utils/ styles/
public/    static files
```

`packages/ui` is available here too, but this app does not use it yet. Its pages keep their own components until the redesign.

## Environment

Copy `.env.example` to `.env` and fill the values.

## Commands

```
npx nx dev @auth-service/user-ui
npx nx build @auth-service/user-ui
```
