# @packages/mail

One place to send email from any service.

Before this, `auth-service`, `admin-service` and `order-service` each had their own copy of the same nodemailer setup, and two of them read templates out of `apps/auth-service/src/utils/email-templates` by walking up from `process.cwd()`. That worked from the repo root and broke anywhere else.

## Usage

```ts
import { sendEmail } from "@packages/mail";

await sendEmail(to, subject, "user-welcome-mail", { name });
```

`templateName` is a file in `templates/` without the `.ejs` extension. `sendEmail` resolves to `true` when the message went out and `false` when it failed, and it logs the error.

## Templates

All the templates live in `templates/`. Add a new one there and pass its name; there is no registry to update.

The folder is found in this order: `MAIL_TEMPLATES_DIR`, then `packages/mail/templates` under the current working directory, then walking up from this file. Set `MAIL_TEMPLATES_DIR` when a service runs from somewhere else.

## Environment

`SMTP_HOST`, `SMTP_PORT`, `SMTP_SERVICE`, `SMTP_USER`, `SMTP_PASS`. The sender address is `SMTP_USER`.

## Not moved here

`product-service/src/services/abandoned-cart.service.ts` has its own sender. It sends from `Bingo Store <SMTP_USER>` and throws on failure instead of returning `false`, so folding it in here would change how the abandoned cart job handles a failed send. Left alone on purpose.
