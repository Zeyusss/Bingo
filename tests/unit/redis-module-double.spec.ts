// The double the reopen specs share is an instrument, so it gets cases of its own. A double that
// answers a script it does not model, or forgets the expiry it was asked for, is the shape this repo
// spent a night closing one layer up: the spec goes green while the thing it stands in for would have
// said no.
//
// Every case here drives the double through the module shape a spec would mock, so what is pinned is
// what a spec actually gets.
import { EXTEND_IF_OURS, RELEASE_IF_OURS, SET_IF_OURS, VERIFY_IF_OURS } from "@packages/libs/cron-lock";
import { redisModuleDouble } from "../helpers/redis-module-double";

const fresh = () => redisModuleDouble().default;

describe("the redis module double", () => {
  it("expires a value written with EX, so a read after the TTL answers absent", async () => {
    const redis = fresh();
    const now = jest.spyOn(Date, "now").mockReturnValue(1_000_000);
    await redis.set("k", "v", "EX", 2);
    expect(await redis.get("k")).toBe("v");

    now.mockReturnValue(1_000_000 + 2_000);
    expect(await redis.get("k")).toBeNull();
    // And the key is gone, not merely hidden: NX can take it again.
    expect(await redis.set("k", "second", "NX")).toBe("OK");
    now.mockRestore();
  });

  it("answers null to SET NX over a live key and OK over an expired one", async () => {
    const redis = fresh();
    const now = jest.spyOn(Date, "now").mockReturnValue(2_000_000);
    await redis.set("k", "first", "PX", 50);
    expect(await redis.set("k", "second", "NX")).toBeNull();

    now.mockReturnValue(2_000_000 + 50);
    expect(await redis.set("k", "second", "NX")).toBe("OK");
    expect(await redis.get("k")).toBe("second");
    now.mockRestore();
  });

  it("runs SET_IF_OURS as a compare and a write: the value lands and the TTL is recorded", async () => {
    const redis = fresh();
    const now = jest.spyOn(Date, "now").mockReturnValue(3_000_000);
    await redis.set("case-decision:case-1", "our-token", "PX", 60_000);

    expect(await redis.eval(SET_IF_OURS, 1, "case-decision:case-1", "our-token", "decided", "86400000")).toBe(1);
    expect(await redis.get("case-decision:case-1")).toBe("decided");

    // The TTL the caller asked for, in milliseconds: a day later it is gone.
    now.mockReturnValue(3_000_000 + 86_400_000 - 1);
    expect(await redis.get("case-decision:case-1")).toBe("decided");
    now.mockReturnValue(3_000_000 + 86_400_000);
    expect(await redis.get("case-decision:case-1")).toBeNull();
    now.mockRestore();
  });

  it("refuses SET_IF_OURS for another token and for an absent key, writing nothing", async () => {
    const redis = fresh();
    await redis.set("k", "their-token", "PX", 60_000);
    expect(await redis.eval(SET_IF_OURS, 1, "k", "our-token", "decided", "1000")).toBe(0);
    expect(await redis.get("k")).toBe("their-token");

    expect(await redis.eval(SET_IF_OURS, 1, "gone", "our-token", "decided", "1000")).toBe(0);
    expect(await redis.get("gone")).toBeNull();
  });

  it("runs the three scripts that were already in the lock", async () => {
    const redis = fresh();
    await redis.set("k", "our-token", "PX", 60_000);
    expect(await redis.eval(VERIFY_IF_OURS, 1, "k", "our-token")).toBe(1);
    expect(await redis.eval(VERIFY_IF_OURS, 1, "k", "other")).toBe(0);
    expect(await redis.eval(EXTEND_IF_OURS, 1, "k", "other", "1000")).toBe(0);
    expect(await redis.eval(EXTEND_IF_OURS, 1, "k", "our-token", "1000")).toBe(1);
    expect(await redis.eval(RELEASE_IF_OURS, 1, "k", "other")).toBe(0);
    expect(await redis.get("k")).toBe("our-token");
    expect(await redis.eval(RELEASE_IF_OURS, 1, "k", "our-token")).toBe(1);
    expect(await redis.get("k")).toBeNull();
  });

  it("throws on a script it does not model, naming the script", async () => {
    const redis = fresh();
    const script = 'if redis.call("get", KEYS[1]) == ARGV[2] then return 1 end return 0';
    await expect(redis.eval(script, 1, "k", "a", "b")).rejects.toThrow(/does not model the script it was given/);
    await expect(redis.eval(script, 1, "k", "a", "b")).rejects.toThrow(/ARGV\[2\]/);
  });
});
