// The code that prepares the guest and reads its result. The worker runs it in QuickJS.
import { MAX_RECIPE_PROGRAM_OUTPUT_BYTES } from "./protocol.ts";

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
export const serializeJson = String.raw`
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

/** Fix the clock and return the original `JSON.parse` of the guest. */
export const guestPrelude = (observedAt: number) =>
  deterministicDate + "(" + observedAt + ");\n" + guestBootstrap;
