# packages

Code shared by more than one app or service. If only one app uses it, it stays in that app.

| Folder | What is in it |
| --- | --- |
| `ui/` | React pieces shared by the seller and admin apps: button, input, modal, table, logo. `ui/components/` has the product form widgets (inputs, color and size selectors, custom properties, rich text editor). |
| `libs/` | Clients and infrastructure: `prisma`, `redis`, `imagekit`, `kafka`, `logs` (structured logger and redaction), `validation` (zod and image checks), `auth` (cookie options). |
| `middleware/` | Express middleware: token checks, role checks, request logging. |
| `error-handler/` | Error classes and the error middleware. |
| `mail/` | Email sender and the ejs templates. |
| `utils/` | Small helpers: `cn`, slug, WebP conversion, WhatsApp, default images. |

Import with the path alias, for example `@packages/libs/prisma` in services and `packages/ui` in the Next apps.
