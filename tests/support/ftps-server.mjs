import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import tls from "node:tls";

/**
 * A small FTP server with explicit TLS for the real curl client: one account and the directories below `root`.
 * `commands` lists what it received. `offersTls` and `afterUpload` change its behavior during a test.
 */
export async function startFtpsServer(t, { root, key, cert, login }) {
  const context = { isServer: true, secureContext: tls.createSecureContext({ key, cert }) };
  const control = { commands: [], offersTls: true, afterUpload: async (_file) => {} };
  const server = net.createServer((plain) => {
    let channel = plain;
    let folder = root;
    let user;
    let passive;
    const reply = (line) => channel.write(`${line}\r\n`);
    const transfer = async (run) => {
      reply("150 Ready");
      const [socket] = await passive;
      await run(new tls.TLSSocket(socket, context));
      reply("226 Done");
    };
    const answer = async (verb, argument) => {
      const file = path.join(folder, path.basename(argument ?? ""));
      if (verb === "CWD") folder = path.join(folder, argument);
      if (verb === "USER") {
        user = argument;
        return reply("331 Password");
      }
      if (verb === "PASS")
        return reply(`${user}:${argument}` === login ? "230 Welcome" : "530 Refused");
      if (verb === "PWD") return reply('257 "/"');
      if (["PBSZ", "PROT", "CWD", "TYPE"].includes(verb)) return reply("200 OK");
      if (verb === "SIZE") return reply(`213 ${(await stat(file)).size}`);
      if (verb === "EPSV") {
        const listener = net.createServer().listen(0, "127.0.0.1");
        await once(listener, "listening");
        passive = once(listener, "connection").finally(() => listener.close());
        return reply(`229 Passive (|||${listener.address().port}|)`);
      }
      if (verb === "NLST") {
        const names = (await readdir(folder)).map((name) => `${name}\r\n`);
        return transfer((data) => pipeline(Readable.from(names), data));
      }
      if (verb === "RETR") return transfer((data) => pipeline(createReadStream(file), data));
      if (verb === "STOR")
        return transfer(async (data) => {
          await pipeline(data, createWriteStream(file));
          await control.afterUpload(file);
        });
      if (verb === "DELE") return rm(file).then(() => reply("250 Deleted"));
      if (verb === "QUIT") return channel.end("221 Bye\r\n");
      return reply("502 Not supported");
    };
    // curl waits for every reply, so one chunk is one command.
    const receive = (chunk) => {
      const [, verb, argument] = /^(\S+) ?(.*?)\r\n$/.exec(chunk);
      control.commands.push(verb);
      if (verb !== "AUTH") return answer(verb, argument).catch((error) => reply(`550 ${error}`));
      if (!control.offersTls) return reply("502 No TLS");
      plain.off("data", receive);
      reply("234 Start TLS");
      channel = new tls.TLSSocket(plain, context);
      channel.on("data", receive).on("error", () => {});
    };
    plain.on("data", receive).on("error", () => {});
    reply("220 Ready");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return Object.assign(control, { url: `ftp://127.0.0.1:${server.address().port}/` });
}
