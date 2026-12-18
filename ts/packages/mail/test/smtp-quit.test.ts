import assert from "node:assert/strict";
import net from "node:net";
import { describe, it } from "node:test";
import type { MailItem } from "../src/message.ts";
import { SmtpTlsMode, smtpSender } from "../src/smtp.ts";

// After the 250 to the message's final dot the server has the mail (RFC 5321 section 4.1.1.4):
// what QUIT then gets back must not fail the send, or the mail goes out again on the retry.
function server(quit: "refuse" | "hang-up"): Promise<{ readonly port: number; readonly commands: string[]; close(): Promise<void> }> {
  const commands: string[] = [];
  const sockets = new Set<net.Socket>();
  const srv = net.createServer((socket) => {
    sockets.add(socket);
    socket.write("220 mock ESMTP\r\n");
    let buf = "";
    let inData = false;
    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (let i = buf.indexOf("\r\n"); i !== -1; i = buf.indexOf("\r\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            socket.write("250 queued\r\n");
          }
          continue;
        }
        commands.push(line.split(" ")[0] ?? "");
        if (line.startsWith("EHLO")) socket.write("250 mock\r\n");
        else if (line === "DATA") {
          inData = true;
          socket.write("354 go on\r\n");
        } else if (line === "QUIT") {
          if (quit === "refuse") socket.write("554 no\r\n");
          else socket.destroy();
        } else socket.write("250 ok\r\n");
      }
    });
  });
  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      resolve({
        port,
        commands,
        close: () =>
          new Promise<void>((done) => {
            for (const s of sockets) s.destroy();
            srv.close(() => done());
          }),
      });
    });
  });
}

const item: MailItem = {
  id: "mail_1",
  type: "orders:billing:invoice:sent",
  to: [{ address: "alice@acme.example" }],
  subject: "Invoice",
  text: "Hello.",
  correlationId: "corr-1",
};

describe("an SMTP send whose QUIT goes wrong", () => {
  for (const quit of ["refuse", "hang-up"] as const) {
    it(`is still sent when the server answers QUIT with ${quit}`, async () => {
      const s = await server(quit);
      try {
        const res = await smtpSender({
          host: "127.0.0.1",
          port: s.port,
          from: "noreply@orders.example",
          tls: SmtpTlsMode.NONE,
          timeoutMs: 5_000,
        }).send(item);
        assert.deepEqual(res, { ok: true, value: undefined });
        assert.deepEqual(s.commands, ["EHLO", "MAIL", "RCPT", "DATA", "QUIT"]);
      } finally {
        await s.close();
      }
    });
  }
});
