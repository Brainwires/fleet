// Copyright (c) Brainwires. Licensed under MIT OR Apache-2.0.
//
// A small JSON Schema (draft 2020-12) validator for the subset the contract schemas in `schemas/`
// use, so tests/contracts.test.ts needs no package and no network. A schema that uses a keyword
// outside the subset is refused outright (`unsupported`), never validated loosely.

/** A schema node. */
export type Schema = boolean | Record<string, unknown>;

/** The keywords this validator understands (anything else in a schema is an error). */
export const SUPPORTED = new Set([
  "$schema",
  "$id",
  "$comment",
  "$defs",
  "$ref",
  "title",
  "description",
  "examples",
  "type",
  "enum",
  "const",
  "properties",
  "required",
  "additionalProperties",
  "patternProperties",
  "propertyNames",
  "minProperties",
  "maxProperties",
  "items",
  "minItems",
  "maxItems",
  "minLength",
  "maxLength",
  "pattern",
  "minimum",
  "maximum",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
]);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Every keyword a schema uses that the validator doesn't support (with its JSON pointer). */
export function unsupported(schema: Schema, at = "#"): string[] {
  if (typeof schema === "boolean") return [];
  const out: string[] = [];
  for (const [k, v] of Object.entries(schema)) {
    if (!SUPPORTED.has(k)) {
      out.push(`${at}/${k}`);
      continue;
    }
    if (k === "properties" || k === "patternProperties" || k === "$defs") {
      for (const [name, sub] of Object.entries(v as Record<string, Schema>)) {
        out.push(...unsupported(sub, `${at}/${k}/${name}`));
      }
    } else if (k === "anyOf" || k === "oneOf" || k === "allOf") {
      (v as Schema[]).forEach((sub, i) => out.push(...unsupported(sub, `${at}/${k}/${i}`)));
    } else if (
      k === "items" || k === "additionalProperties" || k === "propertyNames" || k === "not"
    ) {
      if (typeof v === "object" || typeof v === "boolean") {
        out.push(...unsupported(v as Schema, `${at}/${k}`));
      }
    }
  }
  return out;
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

function hasType(v: unknown, t: string): boolean {
  switch (t) {
    case "integer":
      return typeof v === "number" && Number.isInteger(v);
    case "number":
      return typeof v === "number" && Number.isFinite(v);
    default:
      return typeOf(v) === t;
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Resolve a local `$ref` (`#/$defs/name`, `#`) against the root schema. */
function resolve(root: Schema, ref: string): Schema {
  if (ref === "#") return root;
  if (!ref.startsWith("#/")) throw new Error(`only local $refs are supported: ${ref}`);
  let node: unknown = root;
  for (const part of ref.slice(2).split("/")) {
    if (!isObj(node)) throw new Error(`$ref ${ref} does not resolve`);
    node = node[part.replace(/~1/g, "/").replace(/~0/g, "~")];
  }
  if (node === undefined) throw new Error(`$ref ${ref} does not resolve`);
  return node as Schema;
}

/** Validate `value` against `schema` (with `root` for `$ref`s); the errors, empty when valid. */
export function validate(value: unknown, schema: Schema, root: Schema = schema, at = ""): string[] {
  if (schema === true) return [];
  if (schema === false) return [`${at || "/"}: not allowed`];
  const s = schema;
  const errs: string[] = [];
  const here = at || "/";
  if (typeof s.$ref === "string") errs.push(...validate(value, resolve(root, s.$ref), root, at));
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type as string[] : [s.type as string];
    if (!types.some((t) => hasType(value, t))) {
      errs.push(`${here}: must be ${types.join(" or ")}, is ${typeOf(value)}`);
      return errs;
    }
  }
  if (Array.isArray(s.enum) && !s.enum.some((e) => deepEqual(e, value))) {
    errs.push(`${here}: must be one of ${JSON.stringify(s.enum)}`);
  }
  if ("const" in s && !deepEqual(s.const, value)) {
    errs.push(`${here}: must be ${JSON.stringify(s.const)}`);
  }
  if (typeof value === "string") {
    if (typeof s.minLength === "number" && [...value].length < s.minLength) {
      errs.push(`${here}: shorter than ${s.minLength}`);
    }
    if (typeof s.maxLength === "number" && [...value].length > s.maxLength) {
      errs.push(`${here}: longer than ${s.maxLength}`);
    }
    if (typeof s.pattern === "string" && !new RegExp(s.pattern, "u").test(value)) {
      errs.push(`${here}: does not match ${s.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (typeof s.minimum === "number" && value < s.minimum) {
      errs.push(`${here}: below ${s.minimum}`);
    }
    if (typeof s.maximum === "number" && value > s.maximum) {
      errs.push(`${here}: above ${s.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === "number" && value.length < s.minItems) {
      errs.push(`${here}: fewer than ${s.minItems} items`);
    }
    if (typeof s.maxItems === "number" && value.length > s.maxItems) {
      errs.push(`${here}: more than ${s.maxItems} items`);
    }
    if (s.items !== undefined) {
      value.forEach((x, i) => errs.push(...validate(x, s.items as Schema, root, `${at}/${i}`)));
    }
  }
  if (isObj(value)) {
    const keys = Object.keys(value);
    if (typeof s.minProperties === "number" && keys.length < s.minProperties) {
      errs.push(`${here}: fewer than ${s.minProperties} properties`);
    }
    if (typeof s.maxProperties === "number" && keys.length > s.maxProperties) {
      errs.push(`${here}: more than ${s.maxProperties} properties`);
    }
    for (const r of (s.required as string[] | undefined) ?? []) {
      if (!(r in value)) errs.push(`${here}: missing ${r}`);
    }
    const props = (s.properties ?? {}) as Record<string, Schema>;
    const patterns = Object.entries((s.patternProperties ?? {}) as Record<string, Schema>);
    for (const k of keys) {
      const path = `${at}/${k}`;
      if (s.propertyNames !== undefined) {
        errs.push(...validate(k, s.propertyNames as Schema, root, `${path} (name)`));
      }
      let matched = false;
      if (k in props) {
        matched = true;
        errs.push(...validate(value[k], props[k], root, path));
      }
      for (const [re, sub] of patterns) {
        if (new RegExp(re, "u").test(k)) {
          matched = true;
          errs.push(...validate(value[k], sub, root, path));
        }
      }
      if (!matched && s.additionalProperties !== undefined) {
        errs.push(...validate(value[k], s.additionalProperties as Schema, root, path));
      }
    }
  }
  if (Array.isArray(s.allOf)) {
    for (const sub of s.allOf as Schema[]) errs.push(...validate(value, sub, root, at));
  }
  if (Array.isArray(s.anyOf)) {
    const ok = (s.anyOf as Schema[]).some((sub) => validate(value, sub, root, at).length === 0);
    if (!ok) errs.push(`${here}: matches none of anyOf`);
  }
  if (Array.isArray(s.oneOf)) {
    const n = (s.oneOf as Schema[]).filter((sub) => validate(value, sub, root, at).length === 0)
      .length;
    if (n !== 1) errs.push(`${here}: matches ${n} of oneOf (exactly one needed)`);
  }
  if (s.not !== undefined && validate(value, s.not as Schema, root, at).length === 0) {
    errs.push(`${here}: matches the "not" schema`);
  }
  return errs;
}
