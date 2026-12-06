import express from "express";
const app = express();
app.get("/api/dump-everything", dumpEverything);
