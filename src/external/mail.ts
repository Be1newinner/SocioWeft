import nodemailer from "nodemailer";

/** Sends the app's own emails: confirm your email, reset your password. */
export interface Mailer {
  send(to: string, subject: string, text: string): Promise<void>;
}

/**
 * SMTP from SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS and MAIL_FROM. Without
 * them: on Vercel there is no mailer (email sign-up is off and the page says
 * so; Google sign-in still works); on a local run emails are printed instead.
 */
export function openMailer(env: NodeJS.ProcessEnv = process.env): Mailer | null {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS } = env;
  if (SMTP_HOST && SMTP_PORT && SMTP_USER && SMTP_PASS) {
    const port = Number(SMTP_PORT);
    const transport = nodemailer.createTransport({
      host: SMTP_HOST,
      port,
      secure: port === 465,
      auth: { user: SMTP_USER, pass: SMTP_PASS },
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
    const from = env.MAIL_FROM?.trim() || SMTP_USER;
    return { send: async (to, subject, text) => void (await transport.sendMail({ from, to, subject, text })) };
  }
  if (env.VERCEL) return null;
  return { send: async (to, subject, text) => console.log(`\n[mail to ${to}] ${subject}\n${text}\n`) };
}
