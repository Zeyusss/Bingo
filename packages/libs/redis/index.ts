import Redis from "ioredis";

const redis = new Redis(process.env.REDIS_DATABASE_URL!, {
  // ioredis 6 speaks RESP3 by default (HELLO 3 on connect). Stay on the RESP2 wire
  // protocol every earlier version used until the production Redis host has been
  // checked against RESP3; the reply shapes are the same either way.
  protocol: 2,
  connectTimeout: 10000,
  commandTimeout: 5000, 
  lazyConnect: true, 


  keepAlive: 30000,


  tls: process.env.REDIS_DATABASE_URL?.startsWith("rediss://") ? {} : undefined,
});


redis.on("error", (error: any) => {
  console.error("Redis connection error:", error.message);
  if (
    error.code === "ECONNREFUSED" ||
    error.code === "ETIMEDOUT" ||
    error.code === "EACCES"
  ) {
    console.warn("Redis connection failed, continuing without Redis...");
  }
});

redis.on("connect", () => {
  console.log("Redis connected successfully");
});

redis.on("ready", () => {
  console.log("Redis is ready to accept commands");
});

redis.on("close", () => {
  console.log("Redis connection closed");
});

redis.on("reconnecting", () => {
  console.log("Redis reconnecting...");
});

export default redis;
