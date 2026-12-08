const { MongoMemoryReplSet } = require("mongodb-memory-server");
const fs = require("fs");
(async () => {
  const repl = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: "wiredTiger" } });
  fs.writeFileSync("/tmp/mongo-uri.txt", repl.getUri());
  console.log("up", repl.getUri());
  setInterval(() => {}, 1 << 30);
})().catch((e) => { console.error("FAILED", e.message); process.exit(1); });
