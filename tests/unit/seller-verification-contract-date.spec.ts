// The verification contract is a document the seller signs and uploads back. Its date is
// produced once, on the server, and frozen into the text - the same reasoning as an email,
// and the same defect: `toLocaleDateString()` with no argument answers the runtime's locale
// and its numeric form, which a document signed in Cairo cannot be read against.
//
// The shared formatter is the one every screen already uses: the marketplace's day, en-GB,
// with a month word so the day and the month cannot be swapped.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
// The controller's other module-level imports build clients at load: imagekit needs keys from
// the environment, and this file is about one line of text in the document.
jest.mock("@packages/libs/imagekit", () => ({ __esModule: true, imagekit: {} }));
jest.mock("@packages/libs/imagekit/verification", () => ({
  __esModule: true,
  deleteVerificationFile: jest.fn(),
  signedVerificationUrl: jest.fn(),
  VERIFICATION_FOLDER: "/seller_verification",
}));

import { downloadContract } from "../../apps/seller-service/src/controllers/seller/verification";

const callContract = async () => {
  const sent: string[] = [];
  const res: any = {
    setHeader: jest.fn(),
    status: jest.fn().mockReturnThis(),
    send: jest.fn((body: string) => {
      sent.push(String(body));
      return res;
    }),
  };
  await downloadContract(
    { seller: { id: "seller-1", email: "seller@example.com", name: "Zeyad" } },
    res,
    jest.fn(),
  );
  return sent[0] ?? "";
};

describe("the verification contract's generated date", () => {
  it("prints the marketplace's day in words, not the runtime's numeric form", async () => {
    // 22:30 UTC on 14 December is still 14 December in UTC and already 15 December in Cairo,
    // so this one line pins the day and the zone together: a formatter reading the UTC day
    // prints "14 Dec 2026", and a hardcoded literal cannot pass either.
    const lineAt = async (instant: string) => {
      jest.useFakeTimers({ now: new Date(instant) });
      let text = "";
      try {
        text = await callContract();
      } finally {
        jest.useRealTimers();
      }
      return text.split("\n").find((row) => row.startsWith("Generated on:")) ?? "";
    };

    // 22:30 UTC on 14 December is 15 December in Cairo and still 14 December in UTC.
    const first = await lineAt("2026-12-14T22:30:00Z");
    expect(first).toBe("Generated on: 15 Dec 2026");
    expect(first).not.toMatch(/\d+\/\d+\/\d+/);
    // A day later: 16 December in Cairo, 15 December in UTC. A constant cannot satisfy both.
    expect(await lineAt("2026-12-15T22:30:00Z")).toBe("Generated on: 16 Dec 2026");
  });
});
