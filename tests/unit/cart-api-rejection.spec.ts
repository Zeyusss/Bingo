// A rejected cart request (4xx) must reach the buyer as an error and leave the
// cart alone; only a network drop or a 5xx falls back to local state.
import { isClientRejection, errorMessage } from "../../apps/user-ui/src/utils/api-error";

const err = (status?: number, message = "Nope") => {
  const e = new Error(message) as Error & { status?: number };
  e.status = status;
  return e;
};

it("treats a 4xx as the server refusing the change", () => {
  expect(isClientRejection(err(400))).toBe(true);
  expect(isClientRejection(err(404))).toBe(true);
  expect(isClientRejection(err(409))).toBe(true);
});

it("does not treat a 5xx or a network failure as a refusal", () => {
  expect(isClientRejection(err(500))).toBe(false);
  expect(isClientRejection(err(503))).toBe(false);
  expect(isClientRejection(err(undefined))).toBe(false);
  expect(isClientRejection(new Error("Network Error"))).toBe(false);
  expect(isClientRejection(undefined)).toBe(false);
});

it("surfaces the server's own message, with a fallback", () => {
  expect(errorMessage(err(400, "Only 2 left in stock"), "fallback")).toBe("Only 2 left in stock");
  expect(errorMessage(err(400, "  "), "fallback")).toBe("fallback");
  expect(errorMessage(new Error(""), "fallback")).toBe("fallback");
  expect(errorMessage(undefined, "fallback")).toBe("fallback");
});
