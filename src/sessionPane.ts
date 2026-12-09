/**
 * One pane per MCP session in the cockpit. Without this every session drives whichever
 * pane is in front, so two agents in different projects stomp on each other. A bridge
 * sends its project directory in SCOPE_HEADER; the session's first pane-bound tool call
 * claims a free pane for that project (or opens one), brings it forward, and every call
 * runs with that pane as its target (currentSession), even when calls from two sessions
 * interleave. Ending the session releases the claim, so a restarted session in the same
 * project takes its pane back instead of opening another.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { basename } from "node:path";
import type { IBrowserManager } from "./browserController.ts";

/** One MCP session's claim on a pane. `scope` is its project directory, from the bridge. */
export interface PaneSession {
  scope?: string;
  paneId?: string;
}

/** The session whose tool call is running, so pane lookups target its pane, not the visible one. */
export const currentSession = new AsyncLocalStorage<PaneSession>();

export const SCOPE_HEADER = "x-devloop-scope";

/** Tools that act on a pane: the first one a session calls binds it to its own pane. */
const PANE_TOOL = /^(browser_|dev_|native_|repro$)/;

/** The bridge's project directory, URI-encoded so any path fits in a header. */
export function scopeFromHeaders(headers: Record<string, string | string[] | undefined>): string | undefined {
  const v = headers[SCOPE_HEADER];
  if (typeof v !== "string" || !v) return undefined;
  try {
    return decodeURIComponent(v);
  } catch {
    return undefined;
  }
}

export class SessionPanes {
  private readonly claimed = new Map<string, PaneSession>(); // pane id → the session that owns it
  private readonly binding = new WeakMap<PaneSession, Promise<string>>();

  constructor(private readonly mgr: () => IBrowserManager) {}

  /** Run one tool call for `s`: bind it to its pane if the tool needs one, show that pane, route the call there. */
  async run<T>(s: PaneSession, tool: string, args: Record<string, unknown>, call: () => Promise<T>): Promise<T> {
    if (s.scope && PANE_TOOL.test(tool)) {
      const id = await this.bind(s);
      if (
        !this.mgr()
          .listPanes()
          .find((p) => p.id === id)?.active
      )
        this.mgr().selectPane(id);
    }
    const out = await currentSession.run(s, call);
    this.follow(s, tool, args);
    return out;
  }

  /** The session ended: free its pane for the next session in that project. */
  release(s: PaneSession): void {
    if (s.paneId && this.claimed.get(s.paneId) === s) this.claimed.delete(s.paneId);
  }

  private bind(s: PaneSession): Promise<string> {
    let p = this.binding.get(s); // concurrent first calls from one session share one pane
    if (!p) {
      p = this.claimOrOpen(s).finally(() => this.binding.delete(s));
      this.binding.set(s, p);
    }
    return p;
  }

  private async claimOrOpen(s: PaneSession): Promise<string> {
    const panes = this.mgr().listPanes();
    const open = new Set(panes.map((p) => p.id));
    for (const id of this.claimed.keys()) if (!open.has(id)) this.claimed.delete(id); // closed panes
    if (s.paneId && this.claimed.get(s.paneId) === s) return s.paneId;
    const free = panes.find((p) => p.dev?.cwd === s.scope && !this.claimed.has(p.id));
    const id = free?.id ?? (await this.mgr().newPane(undefined, this.label(s.scope!), undefined, s.scope)).id;
    this.claim(s, id);
    return id;
  }

  /** The project's name, numbered if another pane already has it (two sessions in one repo). */
  private label(scope: string): string {
    const base = basename(scope) || scope;
    const taken = new Set(
      this.mgr()
        .listPanes()
        .map((p) => p.label),
    );
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base} (${n})`)) n++;
    return `${base} (${n})`;
  }

  private claim(s: PaneSession, id: string): void {
    this.release(s);
    this.claimed.set(id, s); // takes it from any other session: an explicit pane_select wins
    s.paneId = id;
  }

  /** An agent that picks a pane itself (pane_new / pane_select / pane_close) moves its claim. */
  private follow(s: PaneSession, tool: string, args: Record<string, unknown>): void {
    if (tool === "pane_new") {
      const created = this.mgr()
        .listPanes()
        .find((p) => p.active);
      if (created) this.claim(s, created.id);
    } else if (tool === "pane_select" && typeof args.id === "string") {
      this.claim(s, args.id);
    } else if (tool === "pane_close" && args.id === s.paneId) {
      this.release(s);
      s.paneId = undefined;
    }
  }
}
