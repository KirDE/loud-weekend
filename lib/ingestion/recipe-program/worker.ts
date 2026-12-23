import { PROGRAM_VM_BYTES } from "../program-budgets.ts";
import QUICKJS_RELEASE from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, Scope } from "quickjs-emscripten-core";
import {
  MAX_RECIPE_PROGRAM_OUTPUT_BYTES,
  PROGRAM_CPU_MS,
  programFailure,
  type RecipeProgramInput,
  type RecipeProgramObject,
  type RecipeProgramResult,
} from "./protocol.ts";

const MAX_VM_STACK = 512 * 1024;

const deterministicDate = `
(observedAt => {
  const NativeDate = globalThis.Date;
  const {construct} = Reflect;
  function Date(...args) {
    if (!new.target) return new NativeDate(observedAt).toString();
    return construct(NativeDate, args.length ? args : [observedAt], new.target);
  }
  Object.defineProperties(Date, {
    now: {value: () => observedAt},
    parse: {value: NativeDate.parse},
    UTC: {value: NativeDate.UTC},
    prototype: {value: NativeDate.prototype, writable: false},
    length: {value: 7}
  });
  Object.defineProperty(NativeDate.prototype, "constructor", {value: Date});
  Object.defineProperty(globalThis, "Date", {value: Date, configurable: false, writable: false});
})
`;

// Browser entity tables use atob during initialization. Keep it entirely in the guest.
const guestBootstrap = String.raw`
Object.defineProperty(Math, "random", {value: undefined, configurable: false});
Object.defineProperty(globalThis, "atob", { value(value) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let encoded = String(value).replace(/[\t\n\f\r ]/g, "");
  if (encoded.length % 4 === 0) encoded = encoded.replace(/={1,2}$/, "");
  if (encoded.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(encoded))
    throw new TypeError("Invalid base64");
  let decoded = "";
  let word = 0;
  let bits = 0;
  for (let index = 0; index < encoded.length; index++) {
    word = (word << 6) | alphabet.indexOf(encoded[index]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      decoded += String.fromCharCode((word >> bits) & 255);
    }
  }
  return decoded;
}});
JSON.parse
`;

// Capture the original intrinsics before a program runs. Project only JSON data properties,
// without invoking a returned object's getters, methods or toJSON.
const serializeJson = String.raw`
(() => {
  const {create, defineProperty, getOwnPropertyDescriptor, getPrototypeOf, setPrototypeOf} = Object;
  const {apply, ownKeys} = Reflect;
  const {isArray} = Array;
  const {isFinite} = Number;
  const stringOf = String;
  const {stringify} = JSON;
  const {exec} = RegExp.prototype;
  const invalidUnicode = /[\u0000\uD800-\uDFFF]/u;
  const objectPrototype = Object.prototype;
  const arrayPrototype = Array.prototype;
  const limit = ${MAX_RECIPE_PROGRAM_OUTPUT_BYTES};
  let nodes = 0;
  let chars = 0;
  const invalid = -1;
  const overflow = -2;
  const countString = (value) => {
    if (apply(exec, invalidUnicode, [value])) throw invalid;
    chars += value.length;
    if (chars > limit) throw overflow;
  };
  function project(value, depth) {
    if (++nodes > 10000 || depth > 24) throw overflow;
    if (value === null || typeof value === "boolean") return value;
    if (typeof value === "string") {
      countString(value);
      return value;
    }
    if (typeof value === "number" && isFinite(value)) return value;
    if (typeof value !== "object") throw invalid;
    const prototype = getPrototypeOf(value);
    const array = isArray(value);
    if (prototype !== (array ? arrayPrototype : objectPrototype) && prototype !== null)
      throw invalid;
    const keys = ownKeys(value);
    if (keys.length > 10000 - nodes) throw overflow;
    const copy = array ? setPrototypeOf([], null) : create(null);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (array && key === "length") continue;
      if (typeof key !== "string" || key === "__proto__" || key === "constructor" || key === "prototype")
        throw invalid;
      const descriptor = getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !getOwnPropertyDescriptor(descriptor, "value"))
        throw invalid;
      if (array && key !== stringOf(index)) throw invalid;
      countString(key);
      defineProperty(copy, key, {
        __proto__: null, value: project(descriptor.value, depth + 1), enumerable: true, configurable: true
      });
    }
    if (array && copy.length !== getOwnPropertyDescriptor(value, "length").value) throw invalid;
    return copy;
  }
  return (value) => {
    try {
      if (value === null || typeof value !== "object" || isArray(value)) return invalid;
      const json = stringify(project(value, 0));
      return json.length > limit ? overflow : json;
    } catch (error) {
      return error === overflow ? overflow : invalid;
    }
  };
})()
`;

type Request = {
  source: string;
  compatibility: string;
  input: RecipeProgramInput;
  observedAt: number;
};

async function run({
  source,
  compatibility,
  input,
  observedAt,
}: Request): Promise<RecipeProgramResult> {
  const module = await newQuickJSWASMModuleFromVariant(QUICKJS_RELEASE);
  let interrupted = false;
  try {
    return Scope.withScope((scope) => {
      const runtime = scope.manage(module.newRuntime());
      runtime.setMemoryLimit(PROGRAM_VM_BYTES);
      runtime.setMaxStackSize(MAX_VM_STACK);
      const vm = scope.manage(runtime.newContext());
      const bootstrap = vm.evalCode(
        deterministicDate + "(" + observedAt + ");\n" + guestBootstrap,
        "parser-runtime.js",
        { type: "global" },
      );
      if (bootstrap.error) {
        scope.manage(bootstrap.error);
        return programFailure("executionFailed");
      }
      const parseJson = scope.manage(bootstrap.value);
      const serializer = vm.evalCode(serializeJson, "parser-runtime.js", { type: "global" });
      if (serializer.error) {
        scope.manage(serializer.error);
        return programFailure("executionFailed");
      }
      const serialize = scope.manage(serializer.value);
      // Keep string bodies out of the JSON envelope. Escaping a 50 MiB input can cost 300 MiB.
      const metadata = JSON.stringify({
        editionYear: input.editionYear,
        documents: input.documents.map((doc) => ({ ...doc, body: "" })),
      });
      const guestInput = vm.callFunction(
        parseJson,
        vm.undefined,
        scope.manage(vm.newString(metadata)),
      );
      if (guestInput.error) {
        scope.manage(guestInput.error);
        return programFailure("executionFailed");
      }
      const value = scope.manage(guestInput.value);
      const documents = scope.manage(vm.getProp(value, "documents"));
      for (const [index, document] of input.documents.entries()) {
        const target = scope.manage(vm.getProp(documents, index));
        // The WASM string bridge terminates at NUL. Decode only that exceptional page as JSON.
        Scope.withScope((page) => {
          const escaped = document.body.includes("\0");
          const text = page.manage(
            vm.newString(escaped ? JSON.stringify(document.body) : document.body),
          );
          if (!escaped) return vm.setProp(target, "body", text);
          const decoded = vm.callFunction(parseJson, vm.undefined, text);
          if (decoded.error) {
            page.manage(decoded.error);
            throw new Error("Cannot install program document");
          }
          vm.setProp(target, "body", page.manage(decoded.value));
        });
      }
      const browser = vm.evalCode(compatibility, "parser-browser.js", { type: "global" });
      if (browser.error) {
        scope.manage(browser.error);
        return programFailure("executionFailed");
      }
      scope.manage(browser.value);

      // The parent wall deadline covers preparation and process stalls. Charge the
      // user-code budget only after the trusted runtime and input are installed.
      const cpuStart = process.cpuUsage();
      const exhausted = () => {
        const { user, system } = process.cpuUsage(cpuStart);
        return (interrupted ||= user + system >= PROGRAM_CPU_MS * 1000);
      };
      runtime.setInterruptHandler(exhausted);
      const script = vm.evalCode('"use strict";\n' + source, "parser-program.js", {
        type: "global",
      });
      if (script.error) {
        scope.manage(script.error);
        return programFailure(interrupted ? "resourceLimit" : "invalidProgram");
      }
      scope.manage(script.value);
      const parser = scope.manage(vm.getProp(vm.global, "parse"));
      if (vm.typeof(parser) !== "function") return programFailure("invalidProgram");
      const returned = vm.callFunction(parser, vm.undefined, value);
      if (returned.error) {
        scope.manage(returned.error);
        return programFailure(interrupted ? "resourceLimit" : "executionFailed");
      }
      const output = vm.callFunction(serialize, vm.undefined, scope.manage(returned.value));
      if (output.error) {
        scope.manage(output.error);
        return programFailure(interrupted ? "resourceLimit" : "invalidOutput");
      }
      const response = scope.manage(output.value);
      if (exhausted()) return programFailure("resourceLimit");
      if (vm.typeof(response) === "number")
        return programFailure(vm.getNumber(response) === -2 ? "outputTooLarge" : "invalidOutput");
      const json = vm.getString(response);
      if (Buffer.byteLength(json) > MAX_RECIPE_PROGRAM_OUTPUT_BYTES)
        return programFailure("outputTooLarge");
      return { status: "parsed", value: JSON.parse(json) as RecipeProgramObject };
    });
  } catch {
    return programFailure(interrupted ? "resourceLimit" : "executionFailed");
  }
}

if (process.send) {
  process.once("message", async (input: Request) => {
    const result = await run(input).catch(() => programFailure("executionFailed"));
    process.send?.(result, () => process.disconnect?.());
  });
}
