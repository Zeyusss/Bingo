# auth-service

Accounts for users, sellers and admins: sign up, login, tokens, passwords, profile, addresses and follows.

Runs on port `6001` by default (set `PORT` to change it). Requests normally come through the API gateway.

## Layout

```
src/
  main.ts            express setup and server start
  routes/            route definitions, one file per area
  controllers/auth/   handlers grouped by resource
  utils/ middleware/ jobs/   only where the service needs them
```

Controllers are split by resource: user-auth, password, profile, addresses, follow, seller, admin. Each file in `controllers/auth/` exports its handlers, and `index.ts` re-exports all of them. Helpers used by more than one file live in `shared.ts`.

## Shared code

Cross service code comes from `packages/` (`error-handler`, `middleware`, `libs`, `mail`). Keep anything only this service uses inside this folder.

## Commands

```
npx nx serve @auth-service/auth-service
npx nx build @auth-service/auth-service
npm run test:unit
```
