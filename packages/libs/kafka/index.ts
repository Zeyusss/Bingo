import { Kafka, logLevel } from "kafkajs";

// Kafka is optional, but "optional" has to be a decision rather than an
// accident: a service that persists through Kafka cannot tell a missing key from
// a deliberate deployment without one, so this says which of the two it was.
export const kafkaTurnedOff = process.env.KAFKA_ENABLED === "false";

export const kafkaEnabled =
  process.env.KAFKA_ENABLED !== "false" && !!process.env.KAFKA_API_KEY;

const brokers = (
  process.env.KAFKA_BROKERS ||
  "d8o0v2p526n3gtifi6m0.any.us-east-1.mpx.prd.cloud.redpanda.com:9092"
)
  .split(",")
  .map((b) => b.trim())
  .filter(Boolean);

export const kafka = new Kafka({
  clientId: process.env.KAFKA_CLIENT_ID || "kafka-service",
  brokers,
  ssl: true,
  sasl: {
    mechanism: "scram-sha-256",
    username: process.env.KAFKA_API_KEY ?? "",
    password: process.env.KAFKA_API_SECRET ?? "",
  },
  connectionTimeout: 3000,
  requestTimeout: 5000,
  retry: { retries: 2, initialRetryTime: 300 },
  logLevel: logLevel.NOTHING,
});
