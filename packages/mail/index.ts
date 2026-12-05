import nodemailer from "nodemailer";
import dotenv from "dotenv";
import ejs from "ejs";
import fs from "fs";
import path from "path";

dotenv.config();

// Without SMTP credentials every send fails, and sendEmail only reports that
// as `false`, so a deploy that forgot them looks healthy until the first buyer
// misses an email. Say so once, loudly, when the service starts. Not a crash:
// local development and tests run without credentials on purpose.
export const missingMailSettings = (env: NodeJS.ProcessEnv = process.env): string[] =>
  ["SMTP_USER", "SMTP_PASS"].filter((name) => !env[name]);

const missing = missingMailSettings();
if (missing.length > 0) {
  console.error(
    `[mail] ${missing.join(" and ")} not set: emails (order receipts, password resets, cart reminders) will fail to send until it is.`
  );
}

// A transport with no timeouts waits for the operating system to give up, and
// a paid order's confirmation used to be sent inline with the webhook: one
// stalled SMTP connection held the request until Stripe retried. These cap the
// wait so a mail problem costs seconds, not the whole delivery.
const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT) || 587,
  service: process.env.SMTP_SERVICE || "gmail",
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  // Chosen to fit a webhook's 20 second budget: a stalled server fails the
  // connection in 5, and a send that connects and then goes quiet gives up at
  // 10. The confirmation itself is sent by a job, so a slow day there costs a
  // later email, not a Stripe retry.
  connectionTimeout: 5_000,
  greetingTimeout: 5_000,
  socketTimeout: 10_000,
});

let cachedTemplateDir: string | null = null;

/**
 * Templates ship with this package, so look next to this file first and
 * fall back to the repo root. MAIL_TEMPLATES_DIR wins if it is set.
 */
const templateDir = (): string => {
  if (cachedTemplateDir) return cachedTemplateDir;

  const candidates: string[] = [];
  if (process.env.MAIL_TEMPLATES_DIR) candidates.push(process.env.MAIL_TEMPLATES_DIR);
  candidates.push(path.join(process.cwd(), "packages", "mail", "templates"));

  let dir = __dirname;
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(dir, "templates"));
    candidates.push(path.join(dir, "packages", "mail", "templates"));
    dir = path.dirname(dir);
  }

  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) {
    throw new Error(
      "mail templates not found. Set MAIL_TEMPLATES_DIR or run from the repo root."
    );
  }

  cachedTemplateDir = found;
  return found;
};

const renderTemplate = (
  templateName: string,
  data: Record<string, any>
): Promise<string> =>
  ejs.renderFile(path.join(templateDir(), `${templateName}.ejs`), data);

export const sendEmail = async (
  to: string,
  subject: string,
  templateName: string,
  data: Record<string, any>
): Promise<boolean> => {
  try {
    const html = await renderTemplate(templateName, data);

    await transporter.sendMail({
      from: `<${process.env.SMTP_USER}>`,
      to,
      subject,
      html,
    });
    return true;
  } catch (error) {
    console.error("Error sending email:", error);
    return false;
  }
};
