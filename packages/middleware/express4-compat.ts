import { Express, NextFunction, Request, Response } from "express";

// Express 5 changed two defaults the services quietly relied on. Keep the
// Express 4 behaviour so the upgrade changes no request outcome:
//  - the query string is parsed with qs again (`a[b]=1`, `tags[]=x` give
//    objects and arrays; Express 5 would hand back flat strings),
//  - `req.body` is `{}` when the request carried no body (Express 5 leaves it
//    undefined, and `const { x } = req.body` then throws a 500 where it used
//    to reach validation and answer 400).
// Call it right after the body parsers.
export const applyExpress4Compat = (app: Express) => {
  app.set("query parser", "extended");
  app.use((req: Request, _res: Response, next: NextFunction) => {
    if (req.body === undefined) req.body = {};
    next();
  });
};
