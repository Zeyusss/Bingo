// Row 886. A beacon event that never reaches the topic is the same loss rows 575, 679
// and 878 are about, one hop earlier in the pipeline, and it left no trace at all.
// Two paths drop an event: a produce that throws (track.ts catch, answers 200 with a
// bare return) and a deployment with Kafka disabled (the !kafkaEnabled return, which
// discards every event). The kafkajs client is built with logLevel NOTHING
// (packages/libs/kafka/index.ts), so nothing underneath says anything either.
//
// The page must never break, so both paths still answer 200. The property is that both
// say what was lost: a line per event for a failed produce, naming the action and the
// shop or product, because a lost-event line is only worth having if it says which
// shop lost what; and one line per process for the disabled path, because that one
// discards every event and a line per event would bury the first.
const kafkaState: { enabled: boolean; send: (...args: any[]) => Promise<unknown> } = {
  enabled: true,
  send: async () => undefined,
};

jest.mock("@packages/libs/kafka", () => ({
  __esModule: true,
  get kafkaEnabled() {
    return kafkaState.enabled;
  },
  kafka: {
    producer: () => ({
      connect: async () => undefined,
      send: (...args: any[]) => kafkaState.send(...args),
    }),
  },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: {
      findUnique: jest.fn(async () => ({ shopId: "shop-from-product" })),
    },
  },
}));

let trackEvent: (req: any, res: any) => Promise<any>;

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined, headers: {} as Record<string, string> };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  res.setHeader = (name: string, value: string) => {
    res.headers[name.toLowerCase()] = value;
  };
  return res;
};

let lines: string[] = [];
let spy: jest.SpyInstance;

beforeAll(() => {
  ({ trackEvent } = require("../../apps/product-service/src/controllers/track"));
});

beforeEach(() => {
  lines = [];
  kafkaState.enabled = true;
  kafkaState.send = async () => undefined;
  spy = jest.spyOn(console, "warn").mockImplementation((...args: any[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  });
});

afterEach(() => {
  spy.mockRestore();
});

const post = async (userId: string, body: Record<string, unknown>) => {
  const res = makeRes();
  await trackEvent({ user: { id: userId }, body }, res);
  return res;
};

it("names the event it lost when the publish throws, and still answers ok", async () => {
  kafkaState.send = async () => {
    throw new Error("KafkaJSRequestTimeoutException: the broker did not answer");
  };

  const res = await post("beacon-produce", { action: "product_view", productId: "p1" });

  // The assertion that carries the fix: today the catch returns 200 and says nothing.
  const lost = lines.filter((line) => line.includes("[product-service]"));
  expect(lost).toHaveLength(1);
  // Which shop lost what is the whole value of the line: the action, and the shop the
  // event was about (read from the product, not from the body).
  expect(lost[0]).toContain("action=product_view");
  expect(lost[0]).toContain("shop=shop-from-product");
  expect(lost[0]).toContain("product=p1");
  // And the page is unaffected: a beacon never breaks a page.
  expect(res.statusCode).toBe(200);
  expect(res.body).toEqual({ status: "ok" });
});

it("says once that a disabled deployment is discarding every event", async () => {
  kafkaState.enabled = false;

  const first = await post("beacon-off-1", { action: "shop_visit", shopId: "s1" });
  const second = await post("beacon-off-2", { action: "product_view", productId: "p1" });

  const said = lines.filter((line) => line.includes("Kafka is disabled"));
  // One line per process, not one per event: this path drops every event, and a line
  // each would bury the first.
  expect(said).toHaveLength(1);
  // It still names what was being lost when it noticed.
  expect(said[0]).toContain("action=shop_visit");
  expect(said[0]).toContain("shop=s1");
  expect(first.statusCode).toBe(200);
  expect(second.statusCode).toBe(200);
  // Nothing was sent: the disabled path does not reach the producer at all.
  expect(second.body).toEqual({ status: "ok" });
});
