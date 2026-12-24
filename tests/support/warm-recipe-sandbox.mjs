// Preload for long test runs: one recipe worker process serves many runs, each in a new QuickJS runtime.
// The production runner is unchanged. Only `spawn` differs, and only in a process that imports this file.
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const { spawn } = childProcess;
const idle = [];
// The worker answers one message and disconnects. Keep it listening instead.
const stay = "data:text/javascript,process.once=process.on;process.disconnect=()=>{}";

childProcess.spawn = (command, args, options) => {
  const entry = Array.isArray(args) ? args.at(-1) : "";
  if (!/[\\/]recipe-program[\\/]worker\.ts$/.test(entry)) return spawn(command, args, options);
  const worker = idle.pop() ?? start(command, args, options);
  worker.ref();
  worker.channel.ref();
  return worker;
};
syncBuiltinESMExports();

function start(command, args, options) {
  const worker = spawn(command, [...args.slice(0, -1), "--import", stay, args.at(-1)], options);
  const { kill } = worker;
  let parsed = false;
  worker.on("message", (result) => (parsed = result.status === "parsed"));
  // The runner kills its process after each run. Reuse it only after a successful one.
  worker.kill = (signal) => {
    if (!parsed) return kill.call(worker, signal);
    parsed = false;
    worker.emit("close");
    for (const event of ["close", "error", "exit"]) worker.removeAllListeners(event);
    worker.unref();
    worker.channel.unref();
    idle.push(worker);
    return true;
  };
  return worker;
}
