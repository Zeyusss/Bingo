# @packages/ui

Shared design-system primitives for the admin and seller dashboards.

Everything here is presentation only: no data fetching, no app state, no routing. If a component needs to know about orders or shops, it belongs in the app, not here.

## What lives here

| File | What it is |
| --- | --- |
| `button.tsx` | Button with the usual variants (default, destructive, outline, secondary, ghost, link) and four sizes |
| `input.tsx` | Text input |
| `modal.tsx` | Dialog that takes `isOpen` and `onClose` |
| `table.tsx` | Table and its parts (header, body, row, head, cell, caption) |
| `logo.tsx` | The square Bingo mark |
| `components/delivery-progress/` | A delivery's progress as a card or the five-step stepper, fed by the answer from `@packages/utils/delivery-status` rather than an index |

`cn` (class name merge helper) lives in `packages/utils/cn.ts`.

## Importing

Apps import through the tsconfig path alias, the same way `packages/ui/components` is imported:

```tsx
import { Button, Input, Table } from "packages/ui";
```

## Notes

- `user-ui` does not use these yet. Its pages are written with inline markup and will move over during the redesign, not before.
- Adding a component here is a two-file change: the component, then the export in `index.ts`.
- Keep class names as they are. Restyling happens in the redesign, not in cleanup work.
