import { expect, test } from "bun:test";
import type { IBrowserManager, PaneInfo } from "../src/browserController.ts";
import { currentSession, type PaneSession, SCOPE_HEADER, SessionPanes, scopeFromHeaders } from "../src/sessionPane.ts";

/** A pane manager that only tracks panes and which one is in front. */
function fakeManager(initial: { cwd?: string; label?: string }[] = []) {
  let n = 0;
  let activeId: string | undefined;
  const panes: { id: string; cwd?: string; label?: string }[] = [];
  const add = (cwd?: string, label?: string) => {
    const id = `pane-${++n}`;
    panes.push({ id, cwd, label });
    activeId = id;
    return id;
  };
  for (const p of initial) add(p.cwd, p.label);
  const info = (p: (typeof panes)[number]): PaneInfo => ({
    id: p.id,
    url: "about:blank",
    active: p.id === activeId,
    label: p.label,
    dev: { running: false, cwd: p.cwd },
  });
  const mgr = {
    created: 0,
    listPanes: () => panes.map(info),
    newPane: async (_url?: string, label?: string, _cmd?: string, cwd?: string) => {
      mgr.created++;
      await new Promise((r) => setTimeout(r, 5)); // creating a view is async in the cockpit
      const id = add(cwd, label);
      return info(panes.find((p) => p.id === id)!);
    },
    selectPane: (id: string) => {
      activeId = id;
      return info(panes.find((p) => p.id === id)!);
    },
    closePane: (id: string) => {
      panes.splice(
        panes.findIndex((p) => p.id === id),
        1,
      );
      return true;
    },
    get activeId() {
      return activeId;
    },
  };
  return mgr;
}

const setup = (initial?: { cwd?: string; label?: string }[]) => {
  const mgr = fakeManager(initial);
  return { mgr, sp: new SessionPanes(() => mgr as unknown as IBrowserManager) };
};
/** Run a tool for `s` and report which pane it was routed to. */
const routedTo = (sp: SessionPanes, s: PaneSession, tool = "browser_navigate", args = {}) =>
  sp.run(s, tool, args, async () => currentSession.getStore()?.paneId);

test("a session's first pane tool opens a pane for its project, labelled and in front", async () => {
  const { mgr, sp } = setup();
  const s: PaneSession = { scope: "/work/hintbit" };
  expect(await routedTo(sp, s)).toBe("pane-1");
  expect(mgr.listPanes()[0]).toMatchObject({ label: "hintbit", active: true, dev: { cwd: "/work/hintbit" } });
  expect(await routedTo(sp, s)).toBe("pane-1"); // and keeps it
  expect(mgr.created).toBe(1);
});

test("two sessions in different projects get separate panes, and each call brings its own pane forward", async () => {
  const { mgr, sp } = setup();
  const a: PaneSession = { scope: "/work/a" };
  const b: PaneSession = { scope: "/work/b" };
  const pa = await routedTo(sp, a);
  const pb = await routedTo(sp, b);
  expect(pa).not.toBe(pb);
  expect(mgr.activeId).toBe(pb);
  await routedTo(sp, a);
  expect(mgr.activeId).toBe(pa);
});

test("interleaved calls stay on their own session's pane", async () => {
  const { sp } = setup();
  const a: PaneSession = { scope: "/work/a" };
  const b: PaneSession = { scope: "/work/b" };
  await routedTo(sp, a);
  await routedTo(sp, b);
  const slow = (s: PaneSession) =>
    sp.run(s, "browser_click", {}, async () => {
      await new Promise((r) => setTimeout(r, 10)); // the other session acts meanwhile
      return currentSession.getStore()?.paneId;
    });
  const [ra, rb] = await Promise.all([slow(a), slow(b)]);
  expect(ra).toBe(a.paneId);
  expect(rb).toBe(b.paneId);
});

test("an existing pane for the project is reused, and freed for the next session when one ends", async () => {
  const { mgr, sp } = setup([{ cwd: "/work/a", label: "a" }]);
  const first: PaneSession = { scope: "/work/a" };
  expect(await routedTo(sp, first)).toBe("pane-1");
  sp.release(first);
  expect(await routedTo(sp, { scope: "/work/a" })).toBe("pane-1");
  expect(mgr.created).toBe(0);
});

test("a second live session in the same project gets its own numbered pane", async () => {
  const { mgr, sp } = setup();
  await routedTo(sp, { scope: "/work/a" });
  await routedTo(sp, { scope: "/work/a" });
  expect(mgr.listPanes().map((p) => p.label)).toEqual(["a", "a (2)"]);
});

test("concurrent first calls from one session open only one pane", async () => {
  const { mgr, sp } = setup();
  const s: PaneSession = { scope: "/work/a" };
  await Promise.all([routedTo(sp, s), routedTo(sp, s), routedTo(sp, s)]);
  expect(mgr.created).toBe(1);
});

test("tools that don't act on a pane, and sessions without a project, don't open panes", async () => {
  const { mgr, sp } = setup();
  await routedTo(sp, { scope: "/work/a" }, "get_logs");
  await routedTo(sp, { scope: "/work/a" }, "pane_list");
  await routedTo(sp, {}, "browser_navigate");
  expect(mgr.created).toBe(0);
});

test("pane_select and pane_new move the session's claim; closing its pane rebinds on the next call", async () => {
  const { mgr, sp } = setup([{ label: "other" }]);
  const s: PaneSession = { scope: "/work/a" };
  await routedTo(sp, s); // pane-2
  await sp.run(s, "pane_select", { id: "pane-1" }, async () => mgr.selectPane("pane-1"));
  expect(s.paneId).toBe("pane-1");
  await sp.run(s, "pane_new", {}, () => mgr.newPane());
  expect(s.paneId).toBe("pane-3");
  await sp.run(s, "pane_close", { id: "pane-3" }, async () => mgr.closePane("pane-3"));
  expect(s.paneId).toBeUndefined();
  expect(await routedTo(sp, s)).toBe("pane-2"); // its project's pane is free again
});

test("scopeFromHeaders decodes the bridge's header and ignores junk", () => {
  expect(scopeFromHeaders({ [SCOPE_HEADER]: encodeURIComponent("/Users/me/Café app") })).toBe("/Users/me/Café app");
  expect(scopeFromHeaders({})).toBeUndefined();
  expect(scopeFromHeaders({ [SCOPE_HEADER]: "%E0%A4%A" })).toBeUndefined();
});
