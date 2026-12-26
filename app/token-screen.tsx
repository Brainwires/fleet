"use client";
// Signing Fleet in: no GitHub CLI token was found (or the stored one was refused). The pasted token
// goes straight to the backend, which checks it, keeps it in the extension's own secure store and
// never sends it back; this page clears its field either way. `TokenForm` is the body, shared with
// the first-run wizard's sign-in step; `TokenScreen` is the full-window card shown when a set-up
// Fleet loses its token.

import { useEffect, useRef, useState } from "denext";
import type { AuthState } from "../lib/model.ts";
import type { TokenCheck } from "../lib/service.ts";

/** What signing in asks of the backend. */
export interface TokenScreenProps {
  readonly auth: AuthState;
  readonly submit: (token: string) => Promise<TokenCheck>;
  readonly retryGh: () => Promise<boolean>;
  readonly usePublic: () => Promise<void>;
  readonly onOpen: (url: string) => void;
}

export const NEW_TOKEN_URL = "https://github.com/settings/personal-access-tokens/new";

/** Which sign-in action is currently running. */
export type SignInMethod = "token" | "gh" | "public";

/** Explicit sign-in form state machine. */
export type SignInState =
  | { readonly phase: "idle"; readonly message: string }
  | { readonly phase: "checking"; readonly method: SignInMethod };

/** The ways in: the GitHub CLI, a pasted token, or public data only. */
export function TokenForm(props: TokenScreenProps & { readonly idPrefix?: string }) {
  const [value, setValue] = useState("");
  const [state, setState] = useState<SignInState>({ phase: "idle", message: "" });
  const checkingRef = useRef(false);
  const alive = useRef(true);
  const id = `${props.idPrefix ?? "signin"}-token`;

  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const busy = state.phase === "checking";

  const run = async (method: SignInMethod, fn: () => Promise<string>) => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setState({ phase: "checking", method });
    try {
      const msg = await fn();
      if (!alive.current) return;
      setState({ phase: "idle", message: msg });
    } catch (err) {
      if (!alive.current) return;
      setState({
        phase: "idle",
        message: err instanceof Error ? err.message : "Something went wrong.",
      });
    } finally {
      checkingRef.current = false;
    }
  };

  return (
    <>
      <ol class="signin-steps">
        <li>
          Either run <code>gh auth login</code>, then{" "}
          <button
            type="button"
            class="linkish"
            disabled={busy}
            onClick={() =>
              void run(
                "gh",
                async () => (await props.retryGh()) ? "" : "Still no token from the GitHub CLI.",
              )}
          >
            {state.phase === "checking" && state.method === "gh"
              ? "checking the GitHub CLI…"
              : "try the GitHub CLI again"}
          </button>
          ,
        </li>
        <li>
          or{" "}
          <a
            href={NEW_TOKEN_URL}
            onClick={(e) => {
              e.preventDefault();
              props.onOpen(NEW_TOKEN_URL);
            }}
          >
            create a fine-grained token
          </a>{" "}
          for the organizations or account you want to watch, and paste it here. Read access to
          Actions shows the jobs; Administration (read) adds the organizations' self-hosted runners;
          Actions "Read and write" is needed for the controls (cancel, re-run, dispatch). It is kept
          in your system keychain.
        </li>
      </ol>
      <form
        class="signin-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (checkingRef.current || busy || value.trim() === "") return;
          const token = value;
          setValue("");
          void run("token", async () => {
            const r = await props.submit(token);
            return r.ok ? "" : r.message;
          });
        }}
      >
        <label class="field" for={id}>
          <span>Token</span>
          <input
            id={id}
            type="password"
            name="token"
            autocomplete="off"
            spellcheck={false}
            disabled={busy}
            value={value}
            onInput={(e) => setValue((e.target as HTMLInputElement).value)}
            placeholder="github_pat_…"
          />
        </label>
        <button type="submit" class="btn btn-primary" disabled={busy || value.trim() === ""}>
          {state.phase === "checking" && state.method === "token" ? "Checking…" : "Save token"}
        </button>
      </form>
      {state.phase === "idle" && state.message
        ? <p class="signin-error" role="alert">{state.message}</p>
        : null}
      <p class="signin-foot">
        <button
          type="button"
          class="linkish"
          disabled={busy}
          onClick={() =>
            void run("public", async () => {
              await props.usePublic();
              return "";
            })}
        >
          {state.phase === "checking" && state.method === "public"
            ? "Continuing without a token…"
            : "Continue without a token"}
        </button>{" "}
        <span class="muted">(public repos only; no runners or pool health)</span>
      </p>
    </>
  );
}

/** The full-window sign-in card. */
export function TokenScreen(props: TokenScreenProps) {
  return (
    <div class="signin">
      <div class="signin-card">
        <h1 class="signin-title">Connect Fleet to GitHub</h1>
        <p class="signin-lead">
          {props.auth === "invalid"
            ? "GitHub refused the token Fleet had. Paste a new one, or sign the GitHub CLI in again."
            : "Fleet reads the GitHub CLI's token when gh is installed and signed in. It found none."}
        </p>
        <TokenForm {...props} />
      </div>
    </div>
  );
}
