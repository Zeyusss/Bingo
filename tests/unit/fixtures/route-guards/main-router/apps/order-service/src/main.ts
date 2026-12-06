import express from "express";
const app = express();
// A router built in a service main and mounted on the app: the gateway forwards
// /order unauthenticated, so its routes need checking exactly like a route
// file's. Nothing about the name says "router".
const zzAdmin = express.Router();
zzAdmin.get("/zz-main-leak", dumpEverything);
app.use("/zz-main", zzAdmin);
