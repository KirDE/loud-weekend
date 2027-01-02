import { PROGRAM_VM_BYTES } from "../program-budgets.ts";
import QUICKJS_RELEASE from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, Scope } from "quickjs-emscripten-core";
import { guestPrelude, serializeJson } from "./guest-runtime.ts";
import {
  MAX_RECIPE_PROGRAM_OUTPUT_BYTES,
  PROGRAM_CPU_MS,
  programFailure,
  type RecipeProgramInput,
  type RecipeProgramObject,
  type RecipeProgramResult,
} from "./protocol.ts";

const MAX_VM_STACK = 512 * 1024;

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
      const bootstrap = vm.evalCode(guestPrelude(observedAt), "parser-runtime.js", {
        type: "global",
      });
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
