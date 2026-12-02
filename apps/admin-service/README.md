# admin-service

Admin dashboard data, users, sellers, categories, sliders, catalog, verifications and notifications.

Runs on port `6005` by default (set `PORT` to change it). Requests normally come through the API gateway.

## Layout

```
src/
  main.ts            express setup and server start
  routes/            route definitions, one file per area
  controllers/admin/   handlers grouped by resource
  utils/ middleware/ jobs/   only where the service needs them
```

Controllers are split by resource: dashboard, users, sellers, admins, categories, sliders, catalog, verifications, notifications. Each file in `controllers/admin/` exports its handlers, and `index.ts` re-exports all of them. Helpers used by more than one file live in `shared.ts`.

## Shared code

Cross service code comes from `packages/` (`error-handler`, `middleware`, `libs`, `mail`). Keep anything only this service uses inside this folder.

## Commands

```
npx nx serve @auth-service/admin-service
npx nx build @auth-service/admin-service
npm run test:unit
```
