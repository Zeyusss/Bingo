// A deliberately unsafe file, used once to measure what the code scanning
// configuration excludes. It is not imported anywhere and it ships in no bundle.
//
// The shape js/path-injection reports: a value read from the request is joined
// into a path with no check. The first version of this probe took the value as a
// plain parameter, which is not a taint source, so a zero from it proved nothing.
// This one reads req.query, which is.
import express from "express";
import fs from "fs";
import path from "path";

const router = express.Router();

router.get("/report", (req, res) => {
  const name = String(req.query.name ?? "report.txt");
  res.type("text/plain").send(fs.readFileSync(path.join("/var/reports", name), "utf8"));
});

export default router;
