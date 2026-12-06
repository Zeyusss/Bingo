// A client of this API parses JSON. Express's own answer to an unmatched path is
// an HTML page, so every service mounts the shared handler as its last route.
import { notFoundHandler } from "@packages/middleware/not-found";

describe("notFoundHandler", () => {
  it("answers 404 in the shape every other failure uses", () => {
    const res: any = { statusCode: 0, body: undefined };
    res.status = (code: number) => {
      res.statusCode = code;
      return res;
    };
    res.json = (body: unknown) => {
      res.body = body;
      return res;
    };

    notFoundHandler({ method: "GET", path: "/api/no-such-route" } as any, res);

    expect(res.statusCode).toBe(404);
    expect(res.body).toEqual({ status: "error", message: "Route not found" });
  });
});
