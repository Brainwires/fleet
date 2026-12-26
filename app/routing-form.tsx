"use client";
// The routing rules' form: WHICH pool takes WHICH job. Built from the routing helper's JSON Schema
// at run time (lib/routing.ts): every field is a typed widget chosen by its schema node (an ordered
// pool list, pool and label pickers, pattern lists, numbers with their range, text with its
// pattern), never a raw text box for the document. The helper checks each draft as it is edited and
// says where the next job of every class would go; Save asks in the OS dialog, and the helper
// writes the file with an audit entry. No pool, label or class name is built in here.

import { type ReactNode, useCallback, useEffect, useRef, useState } from "denext";
import type {
  PoolChoice,
  RoutingPreview,
  RoutingRules,
  RoutingSchema,
  SchemaNode,
} from "../lib/routing.ts";
import type { RoutingLoad, RoutingResult } from "../lib/routing-runner.ts";

/** What the form needs from the backend. */
export interface RoutingApi {
  load(): Promise<RoutingLoad>;
  check(draft: RoutingRules): Promise<RoutingPreview>;
  apply(generation: string, draft: RoutingRules): Promise<RoutingResult>;
  revert(id: string, generation: string): Promise<RoutingResult>;
}

const GITHUB = "github";
type Json = unknown;
const isObj = (v: Json): v is Record<string, Json> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface Ctx {
  readonly root: RoutingSchema["schema"];
  readonly pools: readonly PoolChoice[];
  readonly labels: readonly string[];
}

/** A node with its `$ref` followed (`#/$defs/<name>` only: the helper's schema is one document). */
export function resolve(node: SchemaNode | undefined, root: RoutingSchema["schema"]): SchemaNode {
  let n = node ?? {};
  for (let i = 0; i < 8 && n.$ref; i++) {
    const m = /^#\/\$defs\/([\w-]+)$/.exec(n.$ref);
    const target = m ? root.$defs?.[m[1]] : undefined;
    if (!target) break;
    const { $ref: _r, ...own } = n;
    n = { ...target, ...own };
  }
  return n;
}

/** A value a schema node starts with (a new list item, a new map entry). */
export function blank(node: SchemaNode, root: RoutingSchema["schema"]): Json {
  const n = resolve(node, root);
  if (n.const !== undefined) return n.const;
  if (n.type === "array") return [];
  if (n.type === "integer" || n.type === "number") return n.minimum ?? 0;
  if (n.type === "object") {
    const out: Record<string, Json> = {};
    for (const k of n.required ?? []) out[k] = blank(n.properties?.[k] ?? {}, root);
    return out;
  }
  return "";
}

/** Why a text does not fit its node, or `""`. */
export function textProblem(n: SchemaNode, v: string): string {
  if (n.minLength !== undefined && v.length < n.minLength) {
    return v ? `at least ${n.minLength} characters` : "required";
  }
  if (n.maxLength !== undefined && v.length > n.maxLength) {
    return `at most ${n.maxLength} characters`;
  }
  if (n["x-widget"] === "regex") {
    try {
      new RegExp(v);
    } catch {
      return "not a regular expression";
    }
  }
  if (n.pattern) {
    try {
      if (!new RegExp(n.pattern).test(v)) {
        return n.description ? `expected: ${n.description}` : "not in the expected form";
      }
    } catch {
      return "";
    }
  }
  return "";
}

const move = <T,>(xs: readonly T[], i: number, by: number): T[] => {
  const out = [...xs];
  const j = i + by;
  if (j < 0 || j >= out.length) return out;
  [out[i], out[j]] = [out[j], out[i]];
  return out;
};

function Hint({ text }: { text?: string }) {
  return text ? <p class="rf-hint muted small">{text}</p> : null;
}

/** An ordered list of pools ("github" kept last): most preferred first. */
function OrderWidget(
  props: {
    value: readonly string[];
    onChange: (v: string[]) => void;
    ctx: Ctx;
    label: string;
    disabled?: boolean;
  },
) {
  const { value, onChange, ctx, disabled } = props;
  const pools = value.filter((v) => v !== GITHUB);
  const github = value.includes(GITHUB);
  const emit = (ps: string[], gh: boolean) => onChange(gh ? [...ps, GITHUB] : ps);
  const rest = ctx.pools.filter((p) => !pools.includes(p.name));
  return (
    <div class="rf-order" role="group" aria-label={props.label}>
      <ol class="rf-order-list">
        {pools.map((p, i) => {
          const known = ctx.pools.find((x) => x.name === p);
          return (
            <li key={p} class="rf-order-item">
              <span class="rf-rank">{i + 1}</span>
              <span
                class="rf-pool"
                title={known ? known.labels.join(", ") : "not a pool of this fleet"}
              >
                {p}
                {known ? "" : " (unknown)"}
              </span>
              <button
                type="button"
                class="btn rf-mini"
                disabled={disabled || i === 0}
                onClick={() => emit(move(pools, i, -1), github)}
                aria-label={`Move ${p} up`}
              >
                ↑
              </button>
              <button
                type="button"
                class="btn rf-mini"
                disabled={disabled || i === pools.length - 1}
                onClick={() => emit(move(pools, i, 1), github)}
                aria-label={`Move ${p} down`}
              >
                ↓
              </button>
              <button
                type="button"
                class="btn rf-mini"
                disabled={disabled}
                onClick={() => emit(pools.filter((x) => x !== p), github)}
                aria-label={`Remove ${p}`}
              >
                ✕
              </button>
            </li>
          );
        })}
        {github
          ? (
            <li class="rf-order-item rf-order-gh">
              <span class="rf-rank">{pools.length + 1}</span>
              <span class="rf-pool">GitHub-hosted (the backup, always last)</span>
            </li>
          )
          : null}
      </ol>
      <div class="rf-order-add">
        <select
          aria-label={`Add a pool to ${props.label}`}
          disabled={disabled}
          onChange={(e) => {
            const el = e.target as HTMLSelectElement;
            const v = el.value;
            el.value = "";
            if (v) emit([...pools, v], github);
          }}
        >
          <option value="">Add a pool…</option>
          {rest.map((p) => (
            <option key={p.name} value={p.name}>{p.name} ({p.labels.join(", ")})</option>
          ))}
        </select>
        <label class="rf-check">
          <input
            type="checkbox"
            checked={github}
            disabled={disabled}
            onChange={(e) => emit(pools, (e.target as HTMLInputElement).checked)}
          />
          GitHub-hosted as the backup
        </label>
      </div>
    </div>
  );
}

/** A set of choices as checkboxes (pools, labels). */
function PickWidget(
  props: {
    value: readonly string[];
    choices: readonly { value: string; hint?: string }[];
    onChange: (v: string[]) => void;
    label: string;
    exclude?: string;
    disabled?: boolean;
  },
) {
  const all = [
    ...props.choices,
    ...props.value.filter((v) => !props.choices.some((c) => c.value === v)).map((v) => ({
      value: v,
      hint: "not known here",
    })),
  ];
  return (
    <div class="rf-pick" role="group" aria-label={props.label}>
      {all.filter((c) => c.value !== props.exclude).map((c) => (
        <label key={c.value} class="rf-check" title={c.hint}>
          <input
            type="checkbox"
            checked={props.value.includes(c.value)}
            disabled={props.disabled}
            onChange={(e) =>
              props.onChange(
                (e.target as HTMLInputElement).checked
                  ? [...props.value, c.value]
                  : props.value.filter((v) =>
                    v !== c.value
                  ),
              )}
          />
          {c.value}
        </label>
      ))}
    </div>
  );
}

/** A list of patterns, each its own checked text field. */
function TextListWidget(
  props: {
    value: readonly string[];
    item: SchemaNode;
    onChange: (v: string[]) => void;
    label: string;
    max?: number;
    disabled?: boolean;
  },
) {
  return (
    <div class="rf-list" role="group" aria-label={props.label}>
      {props.value.map((v, i) => {
        const bad = textProblem(props.item, v);
        return (
          <div key={i} class="rf-list-row">
            <input
              type="text"
              class={`rf-text rf-mono${bad ? " is-bad" : ""}`}
              value={v}
              disabled={props.disabled}
              spellcheck={false}
              aria-label={`${props.label} ${i + 1}`}
              aria-invalid={bad ? "true" : undefined}
              onInput={(e) =>
                props.onChange(
                  props.value.map((x, k) => (k === i ? (e.target as HTMLInputElement).value : x)),
                )}
            />
            <button
              type="button"
              class="btn rf-mini"
              disabled={props.disabled}
              onClick={() => props.onChange(props.value.filter((_, k) => k !== i))}
              aria-label={`Remove pattern ${i + 1}`}
            >
              ✕
            </button>
            {bad ? <span class="rf-problem" role="alert">{bad}</span> : null}
          </div>
        );
      })}
      <button
        type="button"
        class="btn rf-add"
        disabled={props.disabled || (props.max !== undefined && props.value.length >= props.max)}
        onClick={() => props.onChange([...props.value, ""])}
      >
        Add a pattern
      </button>
    </div>
  );
}

interface FieldProps {
  readonly node: SchemaNode;
  readonly value: Json;
  readonly onChange: (v: Json) => void;
  readonly ctx: Ctx;
  readonly name: string;
  /** The key of a map entry this field's value sits under (a pool's own name is left out of its pickers). */
  readonly self?: string;
  readonly disabled?: boolean;
}

/** One field, by its schema node. */
export function SchemaField(props: FieldProps): ReactNode {
  const { ctx, onChange, disabled } = props;
  const n = resolve(props.node, ctx.root);
  const label = n.title ?? props.name;
  const widget = n["x-widget"];
  if (n.const !== undefined) return null;

  if (n.type === "array") {
    const value = Array.isArray(props.value) ? props.value as Json[] : [];
    const item = resolve(n.items, ctx.root);
    const strings = value.filter((v): v is string => typeof v === "string");
    if (widget === "order") {
      return (
        <OrderWidget
          value={strings}
          onChange={onChange}
          ctx={ctx}
          label={label}
          disabled={disabled}
        />
      );
    }
    if (widget === "pools") {
      return (
        <PickWidget
          value={strings}
          choices={ctx.pools.map((p) => ({ value: p.name, hint: p.labels.join(", ") }))}
          onChange={onChange}
          label={label}
          exclude={props.self}
          disabled={disabled}
        />
      );
    }
    if (widget === "labels") {
      return (
        <PickWidget
          value={strings}
          choices={ctx.labels.map((l) => ({ value: l }))}
          onChange={onChange}
          label={label}
          disabled={disabled}
        />
      );
    }
    if (item.type === "string") {
      return (
        <TextListWidget
          value={strings}
          item={item}
          onChange={onChange}
          label={label}
          max={n.maxItems}
          disabled={disabled}
        />
      );
    }
    // A list of objects: one card each, in order.
    return (
      <div class="rf-items">
        {value.map((v, i) => {
          const o = isObj(v) ? v : {};
          const heading = String(o.title || o.id || `${label} ${i + 1}`);
          return (
            <fieldset key={i} class="rf-item">
              <legend class="rf-item-head">
                <span class="rf-rank">{i + 1}</span>
                <span class="rf-item-title">{heading}</span>
                <button
                  type="button"
                  class="btn rf-mini"
                  disabled={disabled || i === 0}
                  onClick={() => onChange(move(value, i, -1))}
                  aria-label={`Move ${heading} up`}
                >
                  ↑
                </button>
                <button
                  type="button"
                  class="btn rf-mini"
                  disabled={disabled || i === value.length - 1}
                  onClick={() => onChange(move(value, i, 1))}
                  aria-label={`Move ${heading} down`}
                >
                  ↓
                </button>
                <button
                  type="button"
                  class="btn rf-mini"
                  disabled={disabled}
                  onClick={() => onChange(value.filter((_, k) => k !== i))}
                  aria-label={`Remove ${heading}`}
                >
                  ✕
                </button>
              </legend>
              <SchemaField
                node={item}
                value={v}
                onChange={(nv) => onChange(value.map((x, k) => (k === i ? nv : x)))}
                ctx={ctx}
                name={heading}
                disabled={disabled}
              />
            </fieldset>
          );
        })}
        <button
          type="button"
          class="btn rf-add"
          disabled={disabled || (n.maxItems !== undefined && value.length >= n.maxItems)}
          onClick={() => onChange([...value, blank(item, ctx.root)])}
        >
          Add
        </button>
      </div>
    );
  }

  if (n.type === "object") {
    const value = isObj(props.value) ? props.value : {};
    if (n.properties) {
      const required = n.required ?? [];
      return (
        <div class="rf-object">
          {Object.entries(n.properties).map(([key, child]) => {
            const c = resolve(child, ctx.root);
            if (c.const !== undefined || key === "$schema") return null;
            const set = (nv: Json) => {
              const next = { ...value };
              const empty = nv === undefined || nv === "" ||
                (Array.isArray(nv) && nv.length === 0) ||
                (isObj(nv) && Object.keys(nv).length === 0);
              if (empty && !required.includes(key)) delete next[key];
              else next[key] = nv;
              onChange(next);
            };
            return (
              <div key={key} class={`rf-field rf-field-${c.type ?? "text"}`}>
                <div class="rf-label">
                  {c.title ?? key}
                  {required.includes(key) ? null : <span class="muted small">(optional)</span>}
                </div>
                <div class="rf-control">
                  <SchemaField
                    node={child}
                    value={value[key]}
                    onChange={set}
                    ctx={ctx}
                    name={c.title ?? key}
                    self={props.self}
                    disabled={disabled}
                  />
                  <Hint text={c.description} />
                </div>
              </div>
            );
          })}
        </div>
      );
    }
    // A map: one entry per key (a pool's conditions, a machine's pools).
    const child = typeof n.additionalProperties === "object" ? n.additionalProperties : {};
    const keyNode = resolve(n.propertyNames, ctx.root);
    const poolKeys = keyNode["x-widget"] === "pool";
    const free = ctx.pools.filter((p) => !(p.name in value));
    return (
      <MapField
        label={label}
        value={value}
        onChange={onChange}
        child={child}
        ctx={ctx}
        poolKeys={poolKeys}
        free={free}
        keyNode={keyNode}
        disabled={disabled}
      />
    );
  }

  if (n.type === "integer" || n.type === "number") {
    const v = typeof props.value === "number" ? props.value : "";
    return (
      <input
        type="number"
        class="rf-num"
        aria-label={label}
        min={n.minimum}
        max={n.maximum}
        step={1}
        value={v}
        disabled={disabled}
        onInput={(e) => {
          const t = (e.target as HTMLInputElement).value;
          const x = Number(t);
          onChange(
            t === "" || !Number.isFinite(x)
              ? undefined
              : Math.max(n.minimum ?? -Infinity, Math.min(n.maximum ?? Infinity, Math.round(x))),
          );
        }}
      />
    );
  }

  const v = typeof props.value === "string" ? props.value : "";
  const bad = v ? textProblem(n, v) : "";
  return (
    <>
      <input
        type="text"
        class={`rf-text${widget === "regex" ? " rf-mono" : ""}${bad ? " is-bad" : ""}`}
        aria-label={label}
        aria-invalid={bad ? "true" : undefined}
        spellcheck={false}
        maxLength={n.maxLength}
        value={v}
        disabled={disabled}
        onInput={(e) => onChange((e.target as HTMLInputElement).value)}
      />
      {bad ? <span class="rf-problem" role="alert">{bad}</span> : null}
    </>
  );
}

function MapField(
  props: {
    label: string;
    value: Record<string, Json>;
    onChange: (v: Json) => void;
    child: SchemaNode;
    ctx: Ctx;
    poolKeys: boolean;
    free: readonly PoolChoice[];
    keyNode: SchemaNode;
    disabled?: boolean;
  },
) {
  const { value, onChange, ctx, disabled } = props;
  const [key, setKey] = useState("");
  const bad = !props.poolKeys && key
    ? (textProblem(props.keyNode, key) || (key in value ? "already listed" : ""))
    : "";
  const add = (k: string) => {
    if (!k || k in value) return;
    onChange({ ...value, [k]: blank(props.child, ctx.root) });
    setKey("");
  };
  return (
    <div class="rf-items">
      {Object.entries(value).map(([k, v]) => (
        <fieldset key={k} class="rf-item">
          <legend class="rf-item-head">
            <span class="rf-item-title">{k}</span>
            <button
              type="button"
              class="btn rf-mini"
              aria-label={`Remove ${k}`}
              disabled={disabled}
              onClick={() => {
                const next = { ...value };
                delete next[k];
                onChange(next);
              }}
            >
              ✕
            </button>
          </legend>
          <SchemaField
            node={props.child}
            value={v}
            onChange={(nv) => onChange({ ...value, [k]: nv })}
            ctx={ctx}
            name={k}
            self={k}
            disabled={disabled}
          />
        </fieldset>
      ))}
      <div class="rf-order-add">
        {props.poolKeys
          ? (
            <select
              aria-label={`Add to ${props.label}`}
              disabled={disabled}
              onChange={(e) => {
                const el = e.target as HTMLSelectElement;
                const v = el.value;
                el.value = "";
                add(v);
              }}
            >
              <option value="">Add a pool…</option>
              {props.free.map((p) => <option key={p.name} value={p.name}>{p.name}</option>)}
            </select>
          )
          : (
            <>
              <input
                type="text"
                class={`rf-text rf-key${bad ? " is-bad" : ""}`}
                aria-label={`A new name for ${props.label}`}
                placeholder="name"
                value={key}
                disabled={disabled}
                spellcheck={false}
                onInput={(e) => setKey((e.target as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="btn rf-add"
                disabled={disabled || !key || !!bad}
                onClick={() => add(key)}
              >
                Add
              </button>
              {bad ? <span class="rf-problem" role="alert">{bad}</span> : null}
            </>
          )}
      </div>
    </div>
  );
}

/** "With these rules, the next <class> job goes to: <where>". */
export function PreviewPanel(
  { preview, busy, error }: {
    preview: RoutingPreview | null;
    busy: boolean;
    error?: string | null;
  },
) {
  if (error) return <p class="m-error" role="alert">{error}</p>;
  if (!preview) return <p class="muted" aria-busy={busy}>Checking…</p>;
  return (
    <div class="rf-preview" aria-busy={busy}>
      {preview.errors.length
        ? (
          <ul class="rf-errors" role="alert">
            {preview.errors.map((e, i) => <li key={i}>{e}</li>)}
          </ul>
        )
        : null}
      {preview.warnings.length
        ? <ul class="rf-warnings">{preview.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        : null}
      {preview.ok
        ? (
          <table class="rf-next">
            <caption>With these rules, the next job goes to</caption>
            <tbody>
              {preview.classes.map((c) => (
                <tr key={c.classId}>
                  <th scope="row">
                    {c.title}
                    {c.note ? <span class="muted small">({c.note})</span> : null}
                  </th>
                  <td
                    class={`rf-target${
                      c.next === null ? " is-wait" : c.next === GITHUB ? " is-gh" : ""
                    }`}
                  >
                    {c.next === null
                      ? "waits for our pools"
                      : c.next === GITHUB
                      ? "GitHub-hosted"
                      : c.next}
                  </td>
                  <td class="muted small">
                    {c.candidates.map((x) =>
                      `${x.target === GITHUB ? "GitHub" : x.target}: ${x.why}`
                    ).join(" · ")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
        : null}
    </div>
  );
}

type RoutingLoaded = Extract<RoutingLoad, { ok: true }>;

/** Explicit edit / validation lifecycle for a loaded routing form. */
export type RoutingEditState =
  | { readonly kind: "clean"; readonly preview: RoutingPreview | null }
  | {
    readonly kind: "debouncing";
    readonly seq: number;
    readonly lastPreview: RoutingPreview | null;
  }
  | {
    readonly kind: "checking";
    readonly seq: number;
    readonly lastPreview: RoutingPreview | null;
  }
  | { readonly kind: "checked"; readonly preview: RoutingPreview }
  | { readonly kind: "check-error"; readonly message: string }
  | { readonly kind: "saving"; readonly preview: RoutingPreview | null };

/** Explicit discriminated state machine for {@linkcode RoutingForm}. */
export type RoutingState =
  | { readonly phase: "loading" }
  | { readonly phase: "load-error"; readonly message: string }
  | {
    readonly phase: "ready";
    readonly loaded: RoutingLoaded;
    readonly savedJson: string;
    readonly draft: RoutingRules | null;
    readonly edit: RoutingEditState;
    readonly message: string;
  };

function previewOf(edit: RoutingEditState): RoutingPreview | null {
  if (edit.kind === "clean" || edit.kind === "checked" || edit.kind === "saving") {
    return edit.preview;
  }
  if (edit.kind === "debouncing" || edit.kind === "checking") return edit.lastPreview;
  return null;
}

export function RoutingForm({ api }: { api: RoutingApi }) {
  const [state, setState] = useState<RoutingState>({ phase: "loading" });
  const seq = useRef(0);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const reload = useCallback(async (keepMessage = "") => {
    const req = ++seq.current;
    const l = await api.load().catch(() => ({
      ok: false as const,
      message: "The routing helper couldn't be run.",
    }));
    if (!alive.current || seq.current !== req) return;
    if (!l.ok) {
      setState({ phase: "load-error", message: l.message });
      return;
    }
    setState({
      phase: "ready",
      loaded: l,
      savedJson: JSON.stringify(l.show.rules),
      draft: l.show.rules ? structuredClone(l.show.rules) : null,
      edit: { kind: "clean", preview: l.preview },
      message: keepMessage,
    });
  }, [api]);
  useEffect(() => void reload(), [reload]);

  const debounceSeq = state.phase === "ready" && state.edit.kind === "debouncing"
    ? state.edit.seq
    : null;
  const draftToCheck = state.phase === "ready" ? state.draft : null;

  // Every edit is checked by the helper (debounced), which also previews it.
  useEffect(() => {
    if (debounceSeq === null || !draftToCheck) return;
    const mine = debounceSeq;
    const t = setTimeout(() => {
      if (!alive.current || seq.current !== mine) return;
      setState((cur) =>
        cur.phase === "ready" && cur.edit.kind === "debouncing" && cur.edit.seq === mine
          ? { ...cur, edit: { kind: "checking", seq: mine, lastPreview: cur.edit.lastPreview } }
          : cur
      );
      void api.check(draftToCheck).then(
        (p) => {
          if (!alive.current || seq.current !== mine) return;
          setState((cur) =>
            cur.phase === "ready" && cur.edit.kind === "checking" && cur.edit.seq === mine
              ? { ...cur, edit: { kind: "checked", preview: p } }
              : cur
          );
        },
        (err) => {
          if (!alive.current || seq.current !== mine) return;
          const msg = err instanceof Error && err.message
            ? err.message
            : "The routing helper couldn't check these rules.";
          setState((cur) =>
            cur.phase === "ready" && cur.edit.kind === "checking" && cur.edit.seq === mine
              ? { ...cur, edit: { kind: "check-error", message: msg } }
              : cur
          );
        },
      );
    }, 400);
    return () => clearTimeout(t);
  }, [debounceSeq, draftToCheck, api]);

  if (state.phase === "loading") {
    return <p class="muted" aria-busy="true">Loading the routing rules…</p>;
  }
  if (state.phase === "load-error") return <p class="m-error" role="alert">{state.message}</p>;

  const { loaded, savedJson, draft, edit, message } = state;
  const { schema, show, history } = loaded;
  const dirty = draft !== null && JSON.stringify(draft) !== savedJson;
  const saving = edit.kind === "saving";
  const checking = edit.kind === "debouncing" || edit.kind === "checking";
  const canSave = dirty && edit.kind === "checked" && edit.preview.ok;
  const ctx: Ctx = {
    root: schema.schema,
    pools: schema.pools,
    labels: [...new Set(schema.pools.flatMap((p) => p.labels))].sort(),
  };

  const onEdit = (next: RoutingRules) => {
    if (saving) return;
    const mine = ++seq.current;
    const isDirty = JSON.stringify(next) !== savedJson;
    setState((cur) => {
      if (cur.phase !== "ready" || cur.edit.kind === "saving") return cur;
      if (!isDirty) {
        return {
          ...cur,
          draft: next,
          edit: { kind: "clean", preview: cur.loaded.preview },
        };
      }
      return {
        ...cur,
        draft: next,
        edit: { kind: "debouncing", seq: mine, lastPreview: previewOf(cur.edit) },
      };
    });
  };

  const onDiscard = () => {
    if (saving) return;
    seq.current++;
    setState((cur) =>
      cur.phase === "ready"
        ? {
          ...cur,
          draft: cur.loaded.show.rules ? structuredClone(cur.loaded.show.rules) : null,
          edit: { kind: "clean", preview: cur.loaded.preview },
          message: "",
        }
        : cur
    );
  };

  const act = async (fn: () => Promise<RoutingResult>) => {
    if (saving) return;
    const prevEdit = edit;
    seq.current++;
    setState((cur) =>
      cur.phase === "ready"
        ? { ...cur, edit: { kind: "saving", preview: previewOf(cur.edit) } }
        : cur
    );
    try {
      const r = await fn();
      if (!alive.current) return;
      if (r.ok) {
        await reload(r.message);
      } else {
        setState((cur) =>
          cur.phase === "ready" ? { ...cur, edit: prevEdit, message: r.message } : cur
        );
      }
    } catch {
      if (!alive.current) return;
      setState((cur) =>
        cur.phase === "ready"
          ? { ...cur, edit: prevEdit, message: "The routing helper couldn't be run." }
          : cur
      );
    }
  };
  const newest = history[0];
  return (
    <div class="routing">
      <div class="rf-top">
        <div>
          <h2 class="rf-title">Routing rules</h2>
          <p class="muted small">
            Which pool takes which job. A job belongs to the first class that matches it; the class
            lists the pools that serve it, most preferred first, and a pool takes a job only while
            no pool before it can.
            {show.isDefault
              ? " These are the built-in defaults: saving writes your own rules file."
              : ""}
          </p>
          <p class="muted small rf-file" title={show.file}>{show.file}</p>
        </div>
        <div class="rf-actions">
          <button
            type="button"
            class="btn"
            disabled={!dirty || saving}
            onClick={onDiscard}
          >
            Discard changes
          </button>
          <button
            type="button"
            class="btn btn-primary"
            disabled={!canSave}
            onClick={() => draft && void act(() => api.apply(show.generation, draft))}
          >
            Save…
          </button>
        </div>
      </div>
      {!show.valid
        ? (
          <p class="m-error" role="alert">
            The rules file is not valid ({show.errors.slice(0, 2).join("; ")}): the scheduler keeps
            its last good rules. Fix the file, or save new rules from here once it loads.
          </p>
        )
        : null}
      {message ? <p class="rf-message" role="status">{message}</p> : null}
      <div class="rf-cols">
        <div class="rf-form">
          {draft
            ? (
              <SchemaField
                node={schema.schema}
                value={draft}
                onChange={(v) => onEdit(v as RoutingRules)}
                ctx={ctx}
                name="Routing rules"
                disabled={saving}
              />
            )
            : null}
        </div>
        <aside class="rf-side" aria-label="Preview">
          <h3 class="rf-side-title">{dirty ? "Preview of your changes" : "Right now"}</h3>
          <PreviewPanel
            preview={previewOf(edit)}
            busy={checking}
            error={edit.kind === "check-error" ? edit.message : null}
          />
          <h3 class="rf-side-title">Changes</h3>
          {history.length === 0
            ? <p class="muted small">No change yet.</p>
            : (
              <ul class="rf-history">
                {history.slice(0, 8).map((h, i) => (
                  <li key={h.id}>
                    <span class="muted small">
                      {h.at.replace("T", " ").replace("Z", " UTC")} · {h.actor}
                      {h.kind === "revert" ? " · revert" : ""}
                    </span>
                    <span>{h.summary}</span>
                    {i === 0 && newest
                      ? (
                        <button
                          type="button"
                          class="btn rf-mini"
                          disabled={dirty || saving}
                          onClick={() => void act(() => api.revert(newest.id, show.generation))}
                        >
                          Revert…
                        </button>
                      )
                      : null}
                  </li>
                ))}
              </ul>
            )}
        </aside>
      </div>
    </div>
  );
}
