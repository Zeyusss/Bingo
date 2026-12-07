// A deliberately unsafe file, used once to measure what the code scanning
// configuration excludes. It is not imported anywhere and it ships in no bundle.
//
// The read takes a value from the query string and joins it into a path with no
// check, which is the shape js/path-injection reports. In tests/unit the
// configuration excludes it from analysis, so nothing should be reported here; the
// same file moved into apps/order-service/src should produce exactly one alert.
import fs from "fs";
import path from "path";

export const readReport = (query: { name?: string }): string => {
  const name = String(query.name ?? "report.txt");
  return fs.readFileSync(path.join("/var/reports", name), "utf8");
};
