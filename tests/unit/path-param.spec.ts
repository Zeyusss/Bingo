import { pathParam } from "../../packages/middleware/params";
import { BadRequestError } from "../../packages/error-handler";

describe("pathParam", () => {
  it("returns a string route parameter", () => {
    expect(pathParam({ params: { id: "abc" } }, "id")).toBe("abc");
  });

  it("rejects an array, which a wildcard route produces in Express 5", () => {
    expect(() => pathParam({ params: { id: ["a", "b"] } }, "id")).toThrow(BadRequestError);
  });

  it("rejects a missing parameter", () => {
    expect(() => pathParam({ params: {} }, "id")).toThrow(BadRequestError);
  });
});
