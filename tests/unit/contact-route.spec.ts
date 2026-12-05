// The contact form's server route: it must send through the product's own mail
// path, refuse a request that is missing what it needs, and not become a relay
// for a script.

const sendEmail = jest.fn();
jest.mock("@packages/mail", () => ({ sendEmail: (...args: any[]) => sendEmail(...args) }));

import { POST } from "../../apps/user-ui/src/app/api/contact/route";

const post = (body: Record<string, unknown>, ip = "203.0.113.7") =>
  POST(
    new Request("http://localhost:3000/api/contact", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify(body),
    })
  );

const valid = {
  name: "A buyer",
  email: "buyer@example.com",
  phone: "0100",
  subject: "Where is my order",
  message: "It has been a week.",
  inquiryType: "order",
};

beforeEach(() => {
  jest.clearAllMocks();
  sendEmail.mockResolvedValue(true);
});

it("sends the message through the product's own mail path", async () => {
  const res = await post(valid);
  expect(res.status).toBe(200);
  await expect(res.json()).resolves.toEqual({ ok: true });
  expect(sendEmail).toHaveBeenCalledTimes(1);
  const [to, subject, template, data] = sendEmail.mock.calls[0];
  expect(to).toBeTruthy();
  expect(subject).toContain("Where is my order");
  expect(template).toBe("contact-message");
  expect(data).toMatchObject({ name: "A buyer", email: "buyer@example.com", message: "It has been a week." });
});

it("refuses a request with no message, and sends nothing", async () => {
  const res = await post({ ...valid, message: "   " });
  expect(res.status).toBe(400);
  expect(sendEmail).not.toHaveBeenCalled();
});

it("refuses an address that is not an address", async () => {
  const res = await post({ ...valid, email: "not-an-email" });
  expect(res.status).toBe(400);
  expect(sendEmail).not.toHaveBeenCalled();
});

it("says the message could not be sent when the mailer fails", async () => {
  sendEmail.mockResolvedValue(false);
  const res = await post(valid);
  expect(res.status).toBe(502);
});

it("stops a script from using the form as a relay", async () => {
  for (let i = 0; i < 5; i += 1) {
    expect((await post(valid, "198.51.100.9")).status).toBe(200);
  }
  const blocked = await post(valid, "198.51.100.9");
  expect(blocked.status).toBe(429);
  expect(sendEmail).toHaveBeenCalledTimes(5);
});
