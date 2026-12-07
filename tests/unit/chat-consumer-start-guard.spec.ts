// Row 400: a missing Kafka key used to switch chat persistence off without
// saying so.
//
// kafkaEnabled is false both when a deployment set KAFKA_ENABLED=false on
// purpose and when KAFKA_API_KEY is simply absent, and the consumer treated them
// the same: log a line and return. The service then kept listening, accepting
// sockets and acknowledging sends, so chat messages were accepted and never
// written - the quietest way for data to go missing.
//
// The rule pinned here: only the deliberate state starts without persistence. A
// missing key stops the process at boot, with a message that names the variable
// and says what would otherwise happen.
jest.mock("@packages/libs/redis/message.redis", () => ({
  incrementUnseenCount: jest.fn(),
  unseenMessageKey: jest.fn(),
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { message: { create: jest.fn() } },
}));

const connect = jest.fn();
jest.mock("@packages/libs/kafka", () => ({
  kafkaEnabled: false,
  kafkaTurnedOff: true,
  kafka: {
    consumer: () => ({
      connect,
      subscribe: jest.fn(),
      run: jest.fn(),
      on: jest.fn(),
      events: { CRASH: "consumer.crash" },
    }),
  },
}));

import { chatPersistenceProblem, startConsumer } from "../../apps/chatting-service/src/chat-message.consumer";

const env = (vars: Record<string, string | undefined>): NodeJS.ProcessEnv =>
  ({ ...vars } as NodeJS.ProcessEnv);

describe("chat persistence has to be a decision", () => {
  it("stops the process when the key is missing and nobody said to run without it", () => {
    const problem = chatPersistenceProblem(env({}));

    expect(problem).toContain("KAFKA_API_KEY");
    // The consequence in plain words, because this is what a deploy log shows -
    // and it has to be the true one: the socket still stores the message, so the
    // sentence must not claim chat is lost.
    expect(problem).toContain("still stored and delivered by the socket");
    expect(problem).toContain("Kafka publish will not happen");
    expect(problem).not.toContain("never stored");
    // And the exact way out, so nobody has to read the code at 3am.
    expect(problem).toContain("KAFKA_ENABLED=false");
  });

  it("says nothing when the key is there", () => {
    expect(chatPersistenceProblem(env({ KAFKA_API_KEY: "key" }))).toBeNull();
  });

  it("says nothing when the deployment turned Kafka off on purpose", () => {
    expect(chatPersistenceProblem(env({ KAFKA_ENABLED: "false" }))).toBeNull();
    // Even with a key lying around: the explicit switch wins.
    expect(chatPersistenceProblem(env({ KAFKA_ENABLED: "false", KAFKA_API_KEY: "key" }))).toBeNull();
  });

  it("starts when the deployment said to run without Kafka", async () => {
    const saved = { ...process.env };
    process.env.KAFKA_ENABLED = "false";
    delete process.env.KAFKA_API_KEY;

    await expect(startConsumer()).resolves.toBeUndefined();
    expect(connect).not.toHaveBeenCalled();

    process.env = saved;
  });

  it("refuses to start, rather than start without writing anything", async () => {
    const saved = { ...process.env };
    delete process.env.KAFKA_ENABLED;
    delete process.env.KAFKA_API_KEY;

    await expect(startConsumer()).rejects.toThrow(/KAFKA_API_KEY/);
    // Nothing connected: the refusal is before the consumer exists, not after a
    // failed connection.
    expect(connect).not.toHaveBeenCalled();

    process.env = saved;
  });
});
