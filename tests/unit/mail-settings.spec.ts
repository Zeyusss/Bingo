jest.mock("nodemailer", () => ({ __esModule: true, default: { createTransport: () => ({ sendMail: jest.fn() }) } }));

import { missingMailSettings } from "../../packages/mail";

it("names the SMTP settings that are missing", () => {
  expect(missingMailSettings({} as any)).toEqual(["SMTP_USER", "SMTP_PASS"]);
  expect(missingMailSettings({ SMTP_USER: "a" } as any)).toEqual(["SMTP_PASS"]);
  expect(missingMailSettings({ SMTP_USER: "a", SMTP_PASS: "b" } as any)).toEqual([]);
});
