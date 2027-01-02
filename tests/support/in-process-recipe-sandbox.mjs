// Preload for tests of what happens with the result of a recipe program. The program runs in a V8 context of the
// test process, which takes milliseconds. The sandbox itself (process, QuickJS, limits) has tests of its own.
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import vm from "node:vm";
import { guestPrelude, serializeJson } from "../../lib/ingestion/recipe-program/guest-runtime.ts";
import { programFailure } from "../../lib/ingestion/recipe-program/protocol.ts";

// The real sandbox knows no other time zone.
process.env.TZ = "UTC";
const { spawn } = childProcess;
const scripts = new Map();
function evaluate(context, code) {
  if (!scripts.has(code)) scripts.set(code, new vm.Script(code));
  return scripts.get(code).runInContext(context);
}

function run({ source, compatibility, input, observedAt }) {
  const context = vm.createContext();
  const parseJson = vm.runInContext(guestPrelude(observedAt), context);
  const serialize = evaluate(context, serializeJson);
  const value = parseJson(JSON.stringify(input));
  evaluate(context, compatibility);
  try {
    evaluate(context, '"use strict";\n' + source);
  } catch {
    return programFailure("invalidProgram");
  }
  if (typeof context.parse !== "function") return programFailure("invalidProgram");
  let json;
  try {
    json = serialize(context.parse(value));
  } catch {
    return programFailure("executionFailed");
  }
  if (typeof json === "string") return { status: "parsed", value: JSON.parse(json) };
  return programFailure(json === -2 ? "outputTooLarge" : "invalidOutput");
}

childProcess.spawn = (command, args, options) => {
  const entry = Array.isArray(args) ? args.at(-1) : "";
  if (!/[\\/]recipe-program[\\/]worker\.ts$/.test(entry)) return spawn(command, args, options);
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  child.send = (request) => setImmediate(() => child.emit("message", run(request)));
  child.kill = () => setImmediate(() => child.emit("close"));
  return child;
};
syncBuiltinESMExports();
