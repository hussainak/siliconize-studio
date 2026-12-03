// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Hussain Khan and contributors

// The hardware view panel, "Prepare for FPGA" and the ONLY path that loads a board.
// Owner rule: nothing is loaded from a CodeLens, command or menu. The sequence is
// build -> hardware view (views, fit, verification) -> the "Load onto FPGA" button in the view
// -> confirmation rules (first time per board and port; always for flash).
import * as path from "path";
import * as vscode from "vscode";
import { BoardBar, ensureBoard, selectedBoard } from "./boardBar";
import { compileTarget, describeStep, handleServiceError, hashOf, resolveTarget, runVerify, Target } from "./compile";
import { Ctx, cfg, isCancel, message } from "./ctx";
import { formatSummary } from "./format";
import { FpgaSession, LoadDeclined } from "./fpgaSession";
import { BoardInfo, FitResult, RpcError, ScheduleResult, Timing } from "./protocol";
import { CompileEntry } from "./store";
import { verilogUri } from "./verilogView";
import {
  FromWebview,
  HardwareViewKind,
  PanelContext,
  ThemeKind,
  ToWebview,
  VIEW_KINDS,
  dataflowData,
  panelContext,
  loadOutcome,
  revealPath,
  verifyStepsFor,
  viewErrorText,
} from "./viewModel";
import { makeNonce, page } from "./webviewHtml";

interface Panel {
  key: string;
  panel: vscode.WebviewPanel;
  session: FpgaSession;
  target: Target;
  entry?: CompileEntry;
  board?: BoardInfo;
  view: HardwareViewKind;
  ready: boolean;
  queue: ToWebview[];
  build: NonNullable<PanelContext["build"]>;
  verify?: PanelContext["verify"];
  fit?: FitResult;
  /** The timing report of the build of the board design, once a load built it. */
  timing?: Timing;
  /** The port the design was loaded on from this view (the Try it panel's FPGA target). */
  loadedPort?: string;
  /** Counts the requests for views: an answer for an older design is dropped. */
  generation: number;
  /** The views sent to the page for the current design, and those that could not be made. */
  shown: Set<HardwareViewKind>;
  failed: Map<HardwareViewKind, string>;
}

/** What a hardware view panel holds (the extension's API gives it to tests). */
export interface PanelSnapshot {
  loadState: string;
  detail: string;
  context: PanelContext;
  shown: HardwareViewKind[];
  failed: Record<string, string>;
  loadedPort?: string;
  webviewReady: boolean;
}

function themeKind(t: vscode.ColorTheme): ThemeKind {
  return t.kind === vscode.ColorThemeKind.Light
    ? "light"
    : t.kind === vscode.ColorThemeKind.Dark
      ? "dark"
      : "highContrast";
}

export class HardwareViews {
  private panels = new Map<string, Panel>();

  constructor(
    private readonly ctx: Ctx,
    private readonly bar: BoardBar,
  ) {
    ctx.store.onDidChange((file) => {
      for (const p of this.panels.values()) {
        if (p.target.doc.uri.fsPath === file && p.entry && ctx.store.get(file, p.target.fn.name)?.stale) {
          p.session.invalidate();
          p.loadedPort = undefined;
        }
      }
    });
    vscode.window.onDidChangeActiveColorTheme((t) => {
      for (const p of this.panels.values()) {
        this.post(p, { type: "theme", kind: themeKind(t) });
      }
    });
    // The cursor in the source highlights the hardware made from that line.
    vscode.window.onDidChangeTextEditorSelection((e) => {
      const file = e.textEditor.document.uri.fsPath;
      for (const p of this.panels.values()) {
        if (p.target.doc.uri.fsPath === file) {
          this.post(p, { type: "highlight", file: path.basename(file), line: e.selections[0].active.line + 1 });
        }
      }
    });
  }

  /** The port a design was loaded on with the view's button, if it was (and the source did not change since). */
  loadedPort(file: string, top: string): string | undefined {
    return this.panels.get(`${file}::${top}`)?.loadedPort;
  }

  snapshot(file: string, top: string): PanelSnapshot | undefined {
    const p = this.panels.get(`${file}::${top}`);
    return p && {
      loadState: p.session.state,
      detail: p.session.detail,
      context: this.context(p),
      shown: [...p.shown],
      failed: Object.fromEntries(p.failed),
      loadedPort: p.loadedPort,
      webviewReady: p.ready,
    };
  }

  private post(p: Panel, m: ToWebview): void {
    if (m.type === "show") {
      p.shown.add(m.view);
    } else if (m.type === "error" && m.view) {
      p.failed.set(m.view, m.message);
    }
    if (p.ready) {
      void p.panel.webview.postMessage(m);
    } else {
      p.queue.push(m);
    }
  }

  private open(t: Target): Panel {
    const key = `${t.doc.uri.fsPath}::${t.fn.name}`;
    const existing = this.panels.get(key);
    if (existing) {
      existing.target = t;
      existing.panel.reveal(undefined, true);
      return existing;
    }
    const media = vscode.Uri.joinPath(this.ctx.extension.extensionUri, "media");
    const panel = vscode.window.createWebviewPanel("siliconizeHardware", `Hardware: ${t.fn.name}`, vscode.ViewColumn.Beside, {
      enableScripts: true,
      localResourceRoots: [media],
      retainContextWhenHidden: true,
    });
    const nonce = makeNonce();
    panel.webview.html = page({
      title: "Hardware view",
      cspSource: panel.webview.cspSource,
      nonce,
      body: "",
      scriptUri: panel.webview.asWebviewUri(vscode.Uri.joinPath(media, "webview.js")).toString(),
      worker: true, // the layout of the views runs in a worker made from a blob
    });
    const p: Panel = {
      key,
      panel,
      session: new FpgaSession(),
      target: t,
      view: cfg().get<HardwareViewKind>("defaultHardwareView", "dataflow"),
      ready: false,
      queue: [],
      build: { state: "notRun" },
      generation: 0,
      shown: new Set(),
      failed: new Map(),
    };
    p.session.onChange((state, detail) => this.post(p, { type: "loadState", state, detail }));
    panel.webview.onDidReceiveMessage((m: unknown) => void this.onMessage(p, m));
    panel.onDidDispose(() => this.panels.delete(key));
    this.panels.set(key, p);
    return p;
  }

  private async onMessage(p: Panel, raw: unknown): Promise<void> {
    const m = raw as Partial<FromWebview> & { type?: string };
    if (m.type === "ready") {
      p.ready = true;
      this.post(p, { type: "theme", kind: themeKind(vscode.window.activeColorTheme) });
      this.post(p, { type: "loadState", state: p.session.state, detail: p.session.detail });
      this.postContext(p);
      const q = p.queue;
      p.queue = [];
      for (const x of q) {
        void p.panel.webview.postMessage(x);
      }
    } else if (m.type === "reveal" && typeof m.file === "string" && typeof m.line === "number") {
      await this.reveal(p, m.file, m.line);
    } else if (m.type === "openVerilog") {
      await vscode.commands.executeCommand("siliconizeStudio.openVerilog", { uri: p.target.doc.uri.toString(), name: p.target.fn.name });
    } else if (m.type === "load") {
      await this.load(p, m as Extract<FromWebview, { type: "load" }>);
    }
  }

  private context(p: Panel): PanelContext {
    const port = p.board ? p.loadedPort ?? this.ctx.extension.globalState.get<string>(lastPortKey(p.board.name)) : undefined;
    return panelContext({ top: p.target.fn.name, board: p.board, port, build: p.build, verify: p.verify, fit: p.fit, timing: p.timing });
  }

  private postContext(p: Panel): void {
    this.post(p, { type: "context", data: this.context(p) });
  }

  /** A click in a view: a Python line of the design (or of a module next to it), or a line of the generated Verilog. */
  private async reveal(p: Panel, file: string, line: number): Promise<void> {
    if (!Number.isInteger(line) || line < 1) {
      return;
    }
    const design = p.target.doc.uri.fsPath;
    const uri = file.endsWith(".v") ? verilogUri(design, p.target.fn.name) : vscode.Uri.file(revealPath(file, design));
    try {
      const doc = await vscode.workspace.openTextDocument(uri);
      const pos = new vscode.Position(Math.min(line, doc.lineCount) - 1, 0);
      await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos), viewColumn: vscode.ViewColumn.One });
    } catch {
      /* file not found: ignore */
    }
  }

  /** The compiled design of the panel, compiled now if there is none for this source and board. */
  private async compiled(p: Panel): Promise<CompileEntry | undefined> {
    const t = p.target;
    let entry = this.ctx.store.get(t.doc.uri.fsPath, t.fn.name);
    if (!entry || entry.stale || !entry.result.ok || entry.board !== (cfg().get<string>("board", "") || undefined)) {
      p.build = { state: "running" };
      this.postContext(p);
      entry = await compileTarget(this.ctx, t);
    }
    p.entry = entry;
    p.build = entry ? { state: "ok", detail: formatSummary(entry.summary) } : { state: "fail", detail: "see the Problems panel" };
    this.postContext(p);
    return entry;
  }

  /** Show the hardware of a function (View hardware). Loading stays disabled until a prepare. */
  async show(t: Target, view?: HardwareViewKind): Promise<void> {
    const p = this.open(t);
    p.view = view ?? p.view;
    if (!this.ctx.boards.list.length && cfg().get<string>("board", "")) {
      await this.ctx.boards.load();
    }
    p.board = selectedBoard(this.ctx);
    if (await this.compiled(p)) {
      this.sendViews(p);
    }
  }

  async switchView(t: Target): Promise<void> {
    const pick = await vscode.window.showQuickPick(VIEW_KINDS, { placeHolder: "Hardware view" });
    if (pick) {
      await this.show(t, pick as HardwareViewKind);
    }
  }

  /** Ask the service for the three views; each is shown as it arrives. */
  private sendViews(p: Panel): void {
    const entry = p.entry;
    if (!entry) {
      return;
    }
    const inputHash = hashOf(entry);
    const top = p.target.fn.name;
    const client = this.ctx.client;
    const generation = ++p.generation;
    p.shown.clear();
    p.failed.clear();
    const send = (view: HardwareViewKind, data: Promise<unknown>) => {
      data
        .then((d) => {
          if (generation === p.generation) {
            this.post(p, { type: "show", view, data: d, focus: view === p.view });
          }
        })
        .catch((e) => {
          const text = viewErrorText(e instanceof RpcError ? e.kind : undefined, message(e));
          if (generation === p.generation) {
            this.post(p, { type: "error", view, message: text });
          }
          if (!isCancel(e)) {
            this.ctx.log.appendLine(`${view}: ${text}`);
          }
        });
    };
    send("schematic", client.request("netlist_json", { inputHash }));
    send(
      "dataflow",
      (async () => {
        const graph = await client.request("ir_graph", { inputHash });
        let schedule: ScheduleResult | undefined;
        try {
          schedule = await client.request("schedule", { inputHash });
        } catch (e) {
          this.ctx.log.appendLine(`schedule: ${message(e)}`);
        }
        return dataflowData(graph, schedule, top, entry.file);
      })(),
    );
    if (p.board) {
      send("device", client.request("placement", { inputHash }));
    } else {
      this.post(p, { type: "error", view: "device", message: "Select a board to see the device view." });
    }
  }

  /** Prepare for FPGA: build, verify, show. Never loads. */
  async prepare(t: Target): Promise<void> {
    const board = await ensureBoard(this.ctx, this.bar);
    if (!board) {
      return;
    }
    const p = this.open(t);
    p.board = board;
    p.loadedPort = undefined;
    p.verify = undefined;
    p.fit = undefined;
    p.timing = undefined;
    p.session.beginBuild();
    const entry = await this.compiled(p);
    if (!entry) {
      p.session.finishBuild(false, []);
      return;
    }
    this.sendViews(p);
    const top = t.fn.name;
    const inputHash = hashOf(entry);
    const wanted = verifyStepsFor(entry.result.kind);
    if (entry.result.kind !== "cycle") {
      try {
        p.fit = await this.ctx.client.request("fit", { inputHash });
      } catch (e) {
        this.ctx.log.appendLine(`fit: ${message(e)}`);
      }
    }
    p.verify = wanted.map((step) => ({ step, state: "running" }));
    this.postContext(p);
    const steps = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Siliconize: verifying ${top}`, cancellable: true },
      (_p, token) =>
        runVerify(this.ctx, inputHash, token, (s) => {
          p.verify = p.verify?.map((v) => (v.step === s.step ? { step: s.step, state: s.state, detail: s.detail } : v));
          this.postContext(p);
        }, wanted),
    );
    if (!steps) {
      p.verify = undefined;
      this.postContext(p);
      p.session.fail("verification did not finish");
      return;
    }
    p.verify = steps;
    p.session.finishBuild(true, steps);
    this.postContext(p);
    if (p.session.state === "ready") {
      void vscode.window.showInformationMessage(`${top}: build and verification passed. Press "Load onto FPGA" in the hardware view to use the board.`);
    } else {
      void vscode.window.showWarningMessage(`${top}: ${steps.map(describeStep).join("; ")}`);
    }
  }

  /** The "Load onto FPGA" button. The session refuses unless build and verification passed. */
  private async load(p: Panel, m: { board?: string; port?: string; flash?: boolean }): Promise<void> {
    const ctx = this.ctx;
    const top = p.target.fn.name;
    try {
      await p.session.load(async () => {
        const board = p.board;
        const entry = p.entry;
        if (!board || !entry || entry.board !== board.name || (m.board !== undefined && m.board !== board.name)) {
          throw new Error("The design was not prepared for this board: run Prepare for FPGA again.");
        }
        const flash = m.flash === true;
        const port = await vscode.window.showInputBox({
          title: `Serial port of ${board.title}`,
          prompt: 'The port is never scanned for: type or confirm it ("sim" runs the simulated board).',
          value: m.port ?? ctx.extension.globalState.get<string>(lastPortKey(board.name)) ?? "",
          ignoreFocusOut: true,
        });
        if (!port) {
          throw new LoadDeclined();
        }
        if (ctx.confirmations.needsConfirmation(board.name, port, flash)) {
          const what = flash
            ? `WRITE ${top} to the FLASH of ${board.title} on ${port}? This replaces what is stored on the board.`
            : `Load ${top} onto ${board.title} on ${port}? This is the first time for this board and port.`;
          const pick = await vscode.window.showWarningMessage(what, { modal: true }, flash ? "Write flash" : "Load");
          if (!pick) {
            throw new LoadDeclined();
          }
          if (!flash) {
            await ctx.confirmations.remember(board.name, port);
          }
        }
        await ctx.extension.globalState.update(lastPortKey(board.name), port);
        // The service builds the bitstream with the board's flow, loads it and runs the golden vectors
        // through the board ("sim": the simulated board, nothing is built or loaded).
        const r = await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: `Siliconize: ${flash ? "writing flash" : "loading"} ${top}`, cancellable: true },
          (_pr, token) => ctx.client.request("run_board", { inputHash: hashOf(entry), port, build: true, ...(flash ? { flash: true } : {}) }, token),
        );
        p.timing = r.timing ?? p.timing;
        const out = loadOutcome(r);
        if (r.check === "pins") {
          // The pins are the result: nothing was exchanged over the link, so there is nothing to compare or to call.
          this.postContext(p);
          void vscode.window.showInformationMessage(`${top}: ${out.text}`);
          return out.text;
        }
        const link = r.link;
        const text = out.text;
        const ok = out.ok;
        p.verify = [...(p.verify ?? []).filter((s) => s.step !== "board"), { step: "board", state: ok ? "pass" : "fail", detail: text }];
        if (!ok) {
          this.postContext(p);
          throw new Error(`${top} on ${board.title}: ${text}. The board does not match the Python model.`);
        }
        p.loadedPort = port;
        this.postContext(p);
        if (link.retries > 0) {
          void vscode.window.showWarningMessage(
            `${top}: ${text} (CRC errors ${link.crcErrors}, timeouts ${link.timeouts}, out of step ${link.outOfStep}).`,
          );
        } else {
          void vscode.window.showInformationMessage(`${top}: ${text}.`, "Insert call snippet", "Try it").then((act) => {
            const arg = { uri: p.target.doc.uri.toString(), name: top };
            if (act === "Insert call snippet") {
              void vscode.commands.executeCommand("siliconizeStudio.insertSnippet", arg);
            } else if (act === "Try it") {
              void vscode.commands.executeCommand("siliconizeStudio.tryIt", arg);
            }
          });
        }
        return text;
      });
    } catch (e) {
      if (!isCancel(e)) {
        handleServiceError(ctx, e);
      }
    }
  }
}

export const lastPortKey = (board: string): string => `siliconizeStudio.lastPort.${board}`;

export async function prepareCommand(views: HardwareViews, arg?: { uri?: string; name?: string }): Promise<void> {
  const t = await resolveTarget(arg);
  if (t) {
    await views.prepare(t);
  }
}
