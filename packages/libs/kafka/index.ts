import { Kafka, logLevel } from "kafkajs";

// Kafka is optional. Set KAFKA_ENABLED=false (or leave the API key empty) to run without it.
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
