// language: TypeScript, file: src/mailer.ts
// Klien SMTP minimal tanpa dependensi (net/tls) untuk email faktur pajak.
import net from "node:net";
import tls from "node:tls";

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
  fromName?: string;
}

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export class MailerError extends Error {
  constructor(message: string, public readonly response?: string) {
    super(message);
    this.name = "MailerError";
  }
}

export function isValidEmail(raw: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.trim());
}

class SmtpSocket {
  private buf = "";
  private lines: string[] = [];
  private pending: { resolve: (r: string) => void; reject: (e: Error) => void } | null = null;
  private closed: Error | null = null;

  constructor(private readonly socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => this.onData(chunk.toString("utf8")));
    socket.on("error", (err: Error) => this.fail(err));
    socket.on("close", () => this.fail(new MailerError("SMTP connection closed")));
  }

  private fail(err: Error) {
    if (this.closed) return;
    this.closed = err;
    if (this.pending) {
      const p = this.pending;
      this.pending = null;
      p.reject(err);
    }
  }

  private onData(chunk: string) {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf("\r\n")) >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 2);
      this.lines.push(line);
      // Baris terakhir balasan SMTP: kode 3 digit diikuti spasi.
      if (/^\d{3} /.test(line)) {
        const full = this.lines.join("\n");
        this.lines = [];
        if (this.pending) {
          const p = this.pending;
          this.pending = null;
          p.resolve(full);
        }
      }
    }
  }

  expect(): Promise<string> {
    if (this.closed) return Promise.reject(this.closed);
    if (this.pending) return Promise.reject(new MailerError("SMTP command already pending"));
    return new Promise<string>((resolve, reject) => {
      this.pending = { resolve, reject };
    });
  }

  async command(line: string, expectCode: number, hide = false): Promise<string> {
    this.socket.write(line + "\r\n");
    return this.check(await this.expect(), expectCode, hide ? line.split(" ")[0] : line);
  }

  async rawData(data: string): Promise<void> {
    this.socket.write(data);
  }

  check(response: string, expectCode: number, label: string): string {
    const code = Number(response.slice(0, 3));
    if (code !== expectCode) {
      throw new MailerError(`SMTP error on ${label}: ${response}`, response);
    }
    return response;
  }

  close() {
    this.socket.end();
  }
}

function openSocket(cfg: SmtpConfig, timeoutMs: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = cfg.secure
      ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host })
      : net.connect({ host: cfg.host, port: cfg.port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new MailerError("SMTP connection timeout"));
    }, timeoutMs);
    const ok = () => {
      clearTimeout(timer);
      socket.removeListener("error", onErr);
      resolve(socket);
    };
    const onErr = (err: Error) => {
      clearTimeout(timer);
      reject(new MailerError(`SMTP connection failed: ${err.message}`));
    };
    socket.once("error", onErr);
    if (cfg.secure) socket.once("secureConnect", ok);
    else socket.once("connect", ok);
  });
}

function buildMessage(cfg: SmtpConfig, msg: MailMessage): string {
  const body = msg.html ?? msg.text;
  const contentType = msg.html ? "text/html; charset=utf-8" : "text/plain; charset=utf-8";
  const fromName = String(cfg.fromName ?? "").replace(/[\r\n]+/g, " ").trim();
  const fromHeader = fromName ? `${fromName} <${cfg.from}>` : cfg.from;
  const headers = [
    `From: ${fromHeader}`,
    `To: ${msg.to}`,
    `Subject: ${msg.subject.replace(/[\r\n]+/g, " ")}`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    `Content-Type: ${contentType}`,
    "Content-Transfer-Encoding: 8bit",
  ];
  // Dot-stuffing: baris yang diawali '.' digandakan.
  const stuffed = body.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
  return headers.join("\r\n") + "\r\n\r\n" + stuffed + "\r\n";
}

export async function sendMail(cfg: SmtpConfig, msg: MailMessage, timeoutMs = 15000): Promise<{ to: string; response: string }> {
  if (!cfg.host) throw new MailerError("SMTP host not configured");
  if (!cfg.from || !isValidEmail(cfg.from)) throw new MailerError("SMTP from address invalid");
  if (!isValidEmail(msg.to)) throw new MailerError("Recipient email invalid");

  const socket = await openSocket(cfg, timeoutMs);
  const client = new SmtpSocket(socket);
  try {
    client.check(await client.expect(), 220, "greeting");
    await client.command("EHLO localhost", 250);
    if (cfg.user) {
      await client.command("AUTH LOGIN", 334);
      await client.command(Buffer.from(cfg.user, "utf8").toString("base64"), 334, true);
      await client.command(Buffer.from(cfg.pass, "utf8").toString("base64"), 235, true);
    }
    await client.command(`MAIL FROM:<${cfg.from}>`, 250);
    await client.command(`RCPT TO:<${msg.to}>`, 250);
    await client.command("DATA", 354);
    await client.rawData(buildMessage(cfg, msg) + "\r\n.\r\n");
    const response = client.check(await client.expect(), 250, "DATA");
    try {
      await client.command("QUIT", 221);
    } catch {
      // QUIT tidak wajib sukses; email sudah diterima server.
    }
    return { to: msg.to, response };
  } finally {
    client.close();
  }
}
