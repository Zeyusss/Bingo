// Log metadata is redacted at every depth, not only the top level.
jest.mock("../../packages/libs/kafka", () => ({
  kafka: { producer: () => ({ connect: jest.fn(), send: jest.fn(), disconnect: jest.fn() }) },
  kafkaEnabled: false,
}));

import { sendLog } from "../../packages/libs/logs/send-logs";

const logged = async (metadata: Record<string, any>) => {
  const spy = jest.spyOn(console, "log").mockImplementation(() => {});
  await sendLog({ message: "m", source: "test", metadata });
  const out = spy.mock.calls.map((c) => c.join(" ")).join("\n");
  spy.mockRestore();
  return out;
};

it("redacts a secret nested inside an object", async () => {
  const out = await logged({ request: { headers: { authorization: "Bearer abc123" }, ok: "visible" } });
  expect(out).not.toContain("abc123");
  expect(out).toContain("visible");
});

it("redacts a token inside an array of objects", async () => {
  const out = await logged({ items: [{ refreshToken: "tok-999" }] });
  expect(out).not.toContain("tok-999");
});
