import { requireEnv } from "../../packages/libs/validation/requireEnv";

describe("requireEnv", () => {
  const KEY = "REQUIRE_ENV_TEST_KEY";

  afterEach(() => {
    delete process.env[KEY];
  });

  it("passes when every variable is set", () => {
    process.env[KEY] = "value";
    expect(() => requireEnv(KEY)).not.toThrow();
  });

  it("throws and names the missing variables", () => {
    expect(() => requireEnv(KEY, "ANOTHER_MISSING_KEY")).toThrow(
      "REQUIRE_ENV_TEST_KEY, ANOTHER_MISSING_KEY",
    );
  });

  it("treats an empty string as missing", () => {
    process.env[KEY] = "";
    expect(() => requireEnv(KEY)).toThrow(KEY);
  });
});
