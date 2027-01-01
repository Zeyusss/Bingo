// Row 01MB1MX95R: a job missing from a list that could not be read is not a job that is not there.
//
// `getCronJobDetails` destructured `{ jobs }` from `buildCronJobs` and dropped the read's failure,
// so on a registry outage every job with no recorded run was absent from the list and the request
// answered 404 "Cron job not found" - a claim about the job that the read never supported.
//
// The three states are driven apart here, because the first draft of this fix collapsed two of
// them: a read that failed, a read that worked while one service's entry did not parse, and a list
// that was read and does not contain the job. The middle one is not "the list could not be read" -
// the rows were returned - so it names the service and says the list was read.
jest.mock("@packages/libs/job-runs", () => ({
  __esModule: true,
  readCronJobSources: jest.fn(),
  getJobRecordFailures: jest.fn().mockResolvedValue({ rows: [], readError: null }),
  readJobHistory: jest.fn().mockResolvedValue({ runs: [], readFailed: false }),
  getJobStartedAt: jest.fn().mockResolvedValue(null),
  getLastRunOfSchedule: jest.fn(),
  jobRunOverdue: (input: any) => jest.requireActual("@packages/libs/job-runs").jobRunOverdue(input),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
  canonicalJobId: (id: string) => jest.requireActual("@packages/libs/job-runs").canonicalJobId(id),
}));
jest.mock("@packages/middleware/params", () => ({
  __esModule: true,
  pathParam: (req: any, key: string) => req?.params?.[key],
}));

import { readCronJobSources, getLastRunOfSchedule } from "@packages/libs/job-runs";
import { getCronJobDetails } from "../../apps/admin-service/src/controllers/cron-jobs";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const ask = async (jobId: string) => {
  const res = makeRes();
  await getCronJobDetails({ params: { jobId }, user: { id: "admin-1" } } as any, res);
  return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
};

const entry = (id: string) => ({ service: "order-service", id, expression: "*/5 * * * *", label: null });

beforeEach(() => {
  jest.clearAllMocks();
});

describe("a job asked for while the job list could not be read", () => {
  it("answers that it could not be looked up, not that it was not found", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue({
      registry: [],
      recorded: [],
      readError: "the job registry could not be read (Connection is closed.)",
      unparsed: [],
    });

    const { status, body } = await ask("case_sweep");

    expect(status).toBe(503);
    expect(body.message).toBe("The job list could not be read, so this job could not be looked up");
    expect(body.readError).toContain("Connection is closed.");
  });

  it("says the list was read when only one service's entry did not parse", async () => {
    // The first draft folded the unparsable service into the read error, so this answered "the list
    // could not be read" about a list it was holding, and sent the operator to the registry instead
    // of to the service whose registration is broken.
    (readCronJobSources as jest.Mock).mockResolvedValue({
      registry: [],
      recorded: [],
      readError: null,
      unparsed: ["order-service"],
    });

    const { status, body } = await ask("case_sweep");

    expect(status).toBe(503);
    expect(body.message).toContain("was read");
    expect(body.message).toContain("order-service");
    expect(body.message).not.toContain("could not be read");
    expect(body.readError).toBeUndefined();
    expect(body.unparsed).toEqual(["order-service"]);
  });

  it("still answers not found when the list was read and the job is not in it", async () => {
    (readCronJobSources as jest.Mock).mockResolvedValue({
      registry: [entry("case_sweep")],
      recorded: [],
      readError: null,
      unparsed: [],
    });
    (getLastRunOfSchedule as jest.Mock).mockResolvedValue({ state: "never_ran", jobId: "case_sweep" });

    const { status, body } = await ask("no_such_job");

    expect(status).toBe(404);
    expect(body.message).toBe("Cron job not found");
  });
});
