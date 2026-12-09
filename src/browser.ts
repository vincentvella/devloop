/**
 * Owns a Chrome instance directly via Puppeteer (+ a raw CDP session). Browser
 * events — console messages, uncaught page errors, failed/error-status network
 * responses — are pushed into the shared LogBuffer as they happen, so they land
 * on the same timeline as the dev-server logs and `get_logs_around` can return
 * both sides of a moment.
 */

import puppeteer, {
  type Browser,
  type CDPSession,
  type ConsoleMessage,
  type HTTPRequest,
  type HTTPResponse,
  type KeyInput,
  type Page,
} from "puppeteer";
import type { IBrowserController } from "./browserController.ts";
import { DEVICE_PRESETS, THROTTLE } from "./emulation.ts";
import type { NetDetail } from "./har.ts";
import type { LogBuffer, LogEntry } from "./logBuffer.ts";
import { scrollJs, selectJs } from "./pageActions.ts";
import { type PageSnapshot, snapshotJs } from "./pageSnapshot.ts";
import { attachResolvedStack } from "./sourcemap.ts";

/** Cap a captured body/string to keep the buffer light. */
const cap = (s?: string, max = 2048): string | undefined =>
  s == null ? undefined : s.length > max ? s.slice(0, max) + `… (+${s.length - max})` : s;

export interface BrowserOptions {
  headless: boolean;
  executablePath?: string;
  /** Only log network responses with status >= this (failures are always logged). */
  networkErrorThreshold: number;
  /** Cap on element interactions (click/type/waitForSelector). A wedged action fails instead of hanging. */
  actionTimeoutMs: number;
  /** Cap on navigations. */
  navTimeoutMs: number;
}

export class PuppeteerBrowserController implements IBrowserController {
  readonly kind = "web" as const;
  private browser?: Browser;
  private page?: Page;
  private cdp?: CDPSession;
  /** Pages we've already attached event listeners to (avoid double-attaching on re-acquire). */
  private readonly configured = new WeakSet<Page>();

  constructor(
    private readonly buffer: LogBuffer,
    private readonly opts: BrowserOptions,
  ) {}

  /** In-flight launch, so concurrent first calls share one Chrome instead of racing. */
  private launching?: Promise<void>;

  /** Launch Chrome. Idempotent; callers normally rely on the lazy launch in ensureLivePage. */
  async start(): Promise<void> {
    if (this.browser) return;
    this.launching ??= this.launch().finally(() => {
      this.launching = undefined;
    });
    return this.launching;
  }

  private async launch(): Promise<void> {
    this.browser = await puppeteer.launch({
      headless: this.opts.headless,
      executablePath: this.opts.executablePath,
      defaultViewport: null,
      // CI runners can't use Chrome's sandbox (no user namespaces); opt out via env.
      args: process.env.DEVLOOP_NO_SANDBOX === "true" ? ["--no-sandbox", "--disable-setuid-sandbox"] : [],
    });
    const page = (await this.browser.pages())[0] ?? (await this.browser.newPage());
    await this.setupPage(page);
    process.stderr.write(`[devloop] browser launched (headless=${this.opts.headless})\n`);
  }

  /** Configure a page as the active one: bound timeouts, a fresh CDP session, listeners (once). */
  private async setupPage(page: Page): Promise<void> {
    // Bound every interaction so a wedged page surfaces as a fast error, not a hang.
    page.setDefaultTimeout(this.opts.actionTimeoutMs);
    page.setDefaultNavigationTimeout(this.opts.navTimeoutMs);
    if (!this.configured.has(page)) {
      page.once("close", () => {
        if (this.page === page) {
          this.page = undefined;
          this.cdp = undefined;
        }
      });
      this.attachListeners(page);
      this.configured.add(page);
    }
    this.cdp = await page.createCDPSession();
    this.page = page;
  }

  /** Return a live page — launching Chrome on first use, or re-acquiring one if the target was lost. */
  private async ensureLivePage(): Promise<Page> {
    if (this.browser?.connected === false) {
      // Chrome's CDP link died (crash, or killed across a sleep): drop it so the launch below replaces it.
      this.browser.process()?.kill();
      this.browser = this.page = this.cdp = undefined;
      process.stderr.write("[devloop] browser disconnected; relaunching\n");
    }
    if (this.page && !this.page.isClosed()) return this.page;
    if (!this.browser) {
      // Lazy: Chrome opens on the first browser tool call, not when a session starts,
      // so sessions that never touch the browser never pop a window.
      await this.start();
      if (this.page && !this.page.isClosed()) return this.page;
      if (!this.browser) throw new Error("browser failed to launch");
    }
    const existing = (await this.browser.pages()).find((p) => !p.isClosed());
    const page = existing ?? (await this.browser.newPage());
    await this.setupPage(page);
    this.buffer.push("browser", "console", "[info] [devloop] re-acquired browser page after target loss");
    process.stderr.write("[devloop] re-acquired browser page after target loss\n");
    return page;
  }

  private static readonly STALE =
    /detached|Target closed|Session closed|Connection closed|Execution context was destroyed|page has been closed/i;

  /** Run an op against a live page; on a detach-class error, re-acquire and retry once. */
  private async withRecovery<T>(op: (page: Page) => Promise<T>, label: string): Promise<T> {
    const page = await this.ensureLivePage();
    try {
      return await op(page);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!PuppeteerBrowserController.STALE.test(msg)) throw err;
      this.buffer.push("browser", "pageerror", `[devloop] recovering ${label} from stale target: ${msg}`);
      this.page = undefined;
      this.cdp = undefined;
      const fresh = await this.ensureLivePage();
      return op(fresh); // one retry on a freshly re-acquired page
    }
  }

  private attachListeners(page: Page): void {
    page.on("console", (msg: ConsoleMessage) => {
      // Reserve-then-fill: stamp the slot SYNCHRONOUSLY here so seq/ts reflect
      // true arrival order (no await before push), then resolve the args and
      // patch the same entry in place. This is what removes the ordering skew —
      // enrichment is async, but ordering and timestamps are not.
      const loc = msg.location();
      const entry = this.buffer.push("browser", "console", `[${msg.type()}] ${msg.text()}`, {
        type: msg.type(),
        url: loc.url,
        line: loc.lineNumber,
      });
      void this.enrichConsole(msg, entry);
    });

    page.on("pageerror", (raw) => {
      const err = raw as Error;
      const entry = this.buffer.push("browser", "pageerror", `${err.name}: ${err.message}`, { stack: err.stack });
      if (err.stack) void attachResolvedStack(entry, err.stack); // de-minify via source maps (best-effort)
    });

    page.on("requestfailed", (req: HTTPRequest) => {
      // Failures always hit the timeline (and the ring).
      this.buffer.network(
        `FAILED ${req.method()} ${req.url()} — ${req.failure()?.errorText ?? "unknown"}`,
        {
          kind: "network",
          url: req.url(),
          method: req.method(),
          resourceType: req.resourceType(),
          requestHeaders: req.headers(),
          requestBody: cap(req.postData()),
          startedAt: Date.now(),
          failure: req.failure()?.errorText,
        } satisfies NetDetail,
        undefined,
        true,
      );
    });

    page.on("response", async (res: HTTPResponse) => {
      const status = res.status();
      const onTimeline = status >= this.opts.networkErrorThreshold;
      const req = res.request();
      let responseBody: string | undefined;
      // Body fetch is the costly part — only for the curated (timeline) subset; the ring
      // keeps full metadata for everything (#26).
      if (onTimeline) {
        try {
          const buf = await res.buffer();
          responseBody = buf.includes(0) ? `<binary ${buf.length} bytes>` : cap(buf.toString("utf8"));
        } catch {
          /* no body (redirect/304/etc.) */
        }
      }
      this.buffer.network(
        `${status} ${req.method()} ${res.url()}`,
        {
          kind: "network",
          url: res.url(),
          status,
          statusText: res.statusText(),
          method: req.method(),
          resourceType: req.resourceType(),
          mimeType: res.headers()["content-type"],
          requestHeaders: req.headers(),
          responseHeaders: res.headers(),
          requestBody: cap(req.postData()),
          responseBody,
          startedAt: Date.now(),
        } satisfies NetDetail,
        undefined,
        onTimeline,
      );
    });
  }

  /**
   * Resolve console args to real values and patch them into an already-stamped
   * entry. Mutating the entry in place keeps its arrival-time seq/ts intact
   * while upgrading `console.log(obj)` from "JSHandle@object" to the real value.
   */
  private async enrichConsole(msg: ConsoleMessage, entry: LogEntry): Promise<void> {
    const handles = msg.args();
    if (!handles.length) return; // nothing to enrich; msg.text() placeholder stands
    const values = await Promise.all(
      handles.map(async (h) => {
        try {
          return await h.jsonValue();
        } catch {
          return h.toString(); // non-serializable (DOM nodes, functions, circular)
        }
      }),
    );
    entry.line = `[${msg.type()}] ${values.map((v) => (typeof v === "string" ? v : JSON.stringify(v))).join(" ")}`;
    (entry.detail as Record<string, unknown>).args = values;
  }

  /** Resolve once the page has had no network activity for `idleMs`. */
  async waitForNetworkIdle(idleMs = 500, timeoutMs = 10_000): Promise<void> {
    const page = await this.ensureLivePage();
    await page.waitForNetworkIdle({ idleTime: idleMs, timeout: timeoutMs });
  }

  async navigate(url: string): Promise<{ url: string; status: number | null }> {
    return this.withRecovery(async (page) => {
      const resp = await page.goto(url, { waitUntil: "domcontentloaded" });
      return { url: page.url(), status: resp?.status() ?? null };
    }, `navigate(${url})`);
  }

  async back(): Promise<void> {
    await this.withRecovery((page) => page.goBack({ waitUntil: "domcontentloaded" }).then(() => {}), "back");
  }

  async forward(): Promise<void> {
    await this.withRecovery((page) => page.goForward({ waitUntil: "domcontentloaded" }).then(() => {}), "forward");
  }

  async reload(_hard = false): Promise<void> {
    // Puppeteer's reload has no cache-ignore flag; a plain reload is the closest equivalent.
    await this.withRecovery((page) => page.reload({ waitUntil: "domcontentloaded" }).then(() => {}), "reload");
  }

  async screenshot(fullPage = false): Promise<{ base64: string; mimeType: string }> {
    return this.withRecovery(async (page) => {
      const base64 = await page.screenshot({ encoding: "base64", fullPage, type: "png" });
      return { base64: base64 as string, mimeType: "image/png" };
    }, "screenshot");
  }

  /** Guarantee the promise settles within the action timeout, even if Puppeteer's own check stalls. */
  private withTimeout<T>(p: Promise<T>, label: string): Promise<T> {
    return Promise.race([
      p,
      new Promise<T>((_, reject) =>
        setTimeout(
          () => reject(new Error(`${label} exceeded ${this.opts.actionTimeoutMs}ms (page may be wedged)`)),
          this.opts.actionTimeoutMs,
        ),
      ),
    ]);
  }

  async click(selector: string): Promise<void> {
    await this.withRecovery(
      (page) => this.withTimeout(page.click(selector), `click(${selector})`),
      `click(${selector})`,
    );
  }

  async type(selector: string, text: string): Promise<void> {
    await this.withRecovery(
      (page) => this.withTimeout(page.type(selector, text), `type(${selector})`),
      `type(${selector})`,
    );
  }

  async hover(selector: string): Promise<void> {
    await this.withRecovery(
      (page) => this.withTimeout(page.hover(selector), `hover(${selector})`),
      `hover(${selector})`,
    );
  }

  async scroll(opts: { selector?: string; x?: number; y?: number }): Promise<void> {
    await this.withRecovery(async () => {
      await this.evaluate(scrollJs(opts));
    }, "scroll");
  }

  async select(selector: string, value: string): Promise<void> {
    const ok = await this.evaluate(selectJs(selector, value));
    if (!ok) throw new Error(`No element found for selector: ${selector}`);
  }

  async press(key: string, selector?: string): Promise<void> {
    await this.withRecovery(async (page) => {
      if (selector) await this.withTimeout(page.focus(selector), `focus(${selector})`);
      await page.keyboard.press(key as KeyInput);
    }, `press(${key})`);
  }

  /** Evaluate an expression in page context via raw CDP (sidesteps page CSP on eval). */
  async evaluate(expression: string): Promise<unknown> {
    // ensureLivePage (inside withRecovery) refreshes this.cdp if the target was lost.
    return this.withRecovery(async () => {
      if (!this.cdp) throw new Error("browser not started");
      const result = await this.cdp.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
      });
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.text ?? "evaluation failed");
      }
      return result.result.value;
    }, "evaluate");
  }

  async snapshot(limit?: number): Promise<PageSnapshot> {
    return (await this.evaluate(snapshotJs(limit))) as PageSnapshot;
  }

  async emulate(opts: {
    device?: string;
    width?: number;
    height?: number;
    deviceScaleFactor?: number;
    mobile?: boolean;
    userAgent?: string;
    reset?: boolean;
  }): Promise<void> {
    await this.withRecovery(async (page) => {
      if (opts.reset) {
        await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false });
        return;
      }
      const d = opts.device ? DEVICE_PRESETS[opts.device] : undefined;
      if (opts.device && !d)
        throw new Error(`unknown device preset "${opts.device}" (have: ${Object.keys(DEVICE_PRESETS).join(", ")})`);
      const width = d?.width ?? opts.width;
      const height = d?.height ?? opts.height;
      if (!width || !height) throw new Error("emulate needs a device preset or width+height");
      const mobile = d?.mobile ?? opts.mobile ?? false;
      await page.setViewport({
        width,
        height,
        deviceScaleFactor: d?.deviceScaleFactor ?? opts.deviceScaleFactor ?? 1,
        isMobile: mobile,
        hasTouch: mobile,
      });
      const ua = d?.userAgent ?? opts.userAgent;
      if (ua) await page.setUserAgent(ua);
    }, "emulate");
  }

  async throttle(profile: string): Promise<void> {
    const c = THROTTLE[profile];
    if (!c) throw new Error(`unknown throttle profile "${profile}" (have: ${Object.keys(THROTTLE).join(", ")})`);
    await this.withRecovery(async () => {
      if (!this.cdp) throw new Error("browser not started");
      await this.cdp.send("Network.emulateNetworkConditions", c);
    }, "throttle");
  }

  async clearStorage(_opts: { allOrigins?: boolean } = {}): Promise<void> {
    await this.withRecovery(async (page) => {
      if (this.cdp) {
        await this.cdp.send("Network.clearBrowserCookies");
        try {
          const u = new URL(page.url());
          if (u.protocol.startsWith("http"))
            await this.cdp.send("Storage.clearDataForOrigin", { origin: u.origin, storageTypes: "all" });
        } catch {
          /* opaque origin (about:blank/data:) */
        }
      }
      try {
        await page.evaluate("try{localStorage.clear();sessionStorage.clear();}catch(e){}");
      } catch {
        /* no accessible storage */
      }
    }, "clearStorage");
  }

  async waitFor(opts: {
    selector?: string;
    text?: string;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; waitedMs: number }> {
    const timeout = opts.timeoutMs ?? 10_000;
    const start = Date.now();
    if (!opts.selector && !opts.text) throw new Error("waitFor needs a selector or text");
    try {
      await this.withRecovery(async (page) => {
        if (opts.selector) await page.waitForSelector(opts.selector, { timeout });
        else
          await page.waitForFunction(
            `!!document.body && document.body.innerText.includes(${JSON.stringify(opts.text)})`,
            { timeout },
          );
      }, "waitFor");
      return { ok: true, waitedMs: Date.now() - start };
    } catch {
      return { ok: false, waitedMs: Date.now() - start };
    }
  }

  currentUrl(): string {
    return this.page?.url() ?? "about:blank";
  }

  async close(): Promise<void> {
    await this.browser?.close();
    this.browser = undefined;
    this.page = undefined;
    this.cdp = undefined;
  }
}
