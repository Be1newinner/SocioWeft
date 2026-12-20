import nodemailer from "nodemailer";

/** Sends the app's own emails: confirm your email, reset your password, contact form messages. */
export interface Mailer {
  send(to: string, subject: string, text: string, opts?: { replyTo?: string; attachments?: MailAttachment[]; headers?: Record<string, string> }): Promise<void>;
}

/** A file sent with an email (the client reports' PDF). */
export interface MailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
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
    return {
      send: async (to, subject, text, opts) =>
        void (await transport.sendMail({ from, to, subject, text, ...(opts?.replyTo ? { replyTo: opts.replyTo } : {}), ...(opts?.attachments?.length ? { attachments: opts.attachments } : {}), ...(opts?.headers ? { headers: opts.headers } : {}) })),
    };
  }
  if (env.VERCEL) return null;
  return {
    send: async (to, subject, text, opts) =>
      console.log(`\n[mail to ${to}${opts?.replyTo ? `, reply to ${opts.replyTo}` : ""}] ${subject}\n${text}\n${(opts?.attachments ?? []).map((a) => `[attached ${a.filename}, ${a.content.length} bytes]\n`).join("")}`),
  };
}
