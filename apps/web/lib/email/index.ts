import { env } from "@/lib/env";

/**
 * Email abstraction (BUILD_STACK: Resend). Console provider until RESEND_API_KEY is set.
 */
/** A file attached to an email. `content` is the raw bytes, base64-encoded (Resend's wire format). */
export interface EmailAttachment {
  filename: string;
  content: string; // base64
  contentType?: string;
}
export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  from?: string;
  attachments?: EmailAttachment[];
}
export interface EmailResult {
  ok: boolean;
  provider: string;
  id?: string;
  error?: string;
}

const DEFAULT_FROM = "Omnischools <noreply@omnischools.gh>";

class ConsoleEmailProvider {
  readonly name = "console";
  async send({ to, subject, attachments }: EmailMessage): Promise<EmailResult> {
    const att = attachments?.length ? ` (+${attachments.length} attachment)` : "";
    console.info(`[email:console] → ${to}: ${subject}${att}`);
    return { ok: true, provider: this.name, id: `console-${Date.now()}` };
  }
}

class ResendEmailProvider {
  readonly name = "resend";
  async send(msg: EmailMessage): Promise<EmailResult> {
    try {
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: msg.from ?? DEFAULT_FROM,
          to: msg.to,
          subject: msg.subject,
          html: msg.html,
          ...(msg.attachments?.length
            ? {
                attachments: msg.attachments.map((a) => ({
                  filename: a.filename,
                  content: a.content,
                  ...(a.contentType ? { content_type: a.contentType } : {}),
                })),
              }
            : {}),
        }),
      });
      if (!res.ok) return { ok: false, provider: this.name, error: `HTTP ${res.status}` };
      const data = (await res.json()) as { id?: string };
      return { ok: true, provider: this.name, id: data.id };
    } catch (err) {
      return { ok: false, provider: this.name, error: String(err) };
    }
  }
}

export async function sendEmail(msg: EmailMessage): Promise<EmailResult> {
  const provider = env.RESEND_API_KEY
    ? new ResendEmailProvider()
    : new ConsoleEmailProvider();
  return provider.send(msg);
}
