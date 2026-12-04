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

it("keeps a Date as an ISO string and an Error as its message", async () => {
  const out = await logged({ at: new Date("2026-12-01T00:00:00Z"), err: new Error("boom") });
  expect(out).toContain("2026-12-01T00:00:00.000Z");
  expect(out).toContain("boom");
});

it("does not throw on a circular metadata object", async () => {
  const meta: any = { name: "loop" };
  meta.self = meta;
  const out = await logged(meta);
  expect(out).toContain("loop");
});

it("falls back when the metadata cannot be read at all", async () => {
  const meta: any = {};
  Object.defineProperty(meta, "bad", { enumerable: true, get() { throw new Error("nope"); } });
  const out = await logged(meta);
  expect(out).toContain("metadataDropped");
});

