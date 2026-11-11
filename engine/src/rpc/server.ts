import { buildIllustrator } from "../settings.js";
import { mockIllustrator } from "../illustrator.js";
import { designCouncil, mockDesigner, realDesigner } from "../designer.js";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { listPersonas, listPresets, loadPreset, mockify, type CliName, type CouncilConfig } from "../config.js";
import { cliInfo, doctor, installedClis, readHealth, resolveAvailable, usableClis, writeHealth } from "../doctor.js";
import { Engine, type TransportFor } from "../engine.js";
import { councilFromWire, savePreset } from "../library.js";
import { createTransport } from "../transports/index.js";
import { autoReport } from "../improve/report.js";
import { scriptedMock } from "../mock/scripted.js";
import { councilWorkflow } from "../workflows/council.js";
import { checkEdit, METERED_CLIS, Room, type TransportFactory } from "../room/room.js";
import { projectScope } from "../room/ledger.js";
import { MOCK_SUPPORT, personaIn, roomTransports, supportFor } from "../room/setup.js";
import { RoomStore } from "../room/store.js";
import { SetupChat } from "../room/setupchat.js";
import { defaultModel, listModels } from "../models.js";
import { meters } from "../usage.js";

/** Harnesses whose models are paid per token, so their members' turns are priced. */
import { cachedCatalog, getCatalog, mockCatalog, modelMenu, resetCatalog } from "../catalog.js";
import { noteRecent, readProviders, readRecent, updateProviders } from "../providers.js";
import { personaFor, Workspace } from "../room/workspace.js";

/**
 * NDJSON JSON-RPC over stdio. Client -> engine: {id, method, params}. Engine -> client:
 * {id, result|error} for requests, and {event, data} for engine events (no id).
 *
 * Methods: session.start {preset | config, topic, repo, rounds?, protocol?, pause?, mock?}, session.continue {stop?}, session.steer {text, question?},
 * session.interject {to, text}, session.abort, session.configure {pause?, rounds?}, presets.list, personas.list, clis.list,
 * presets.save {name, config}, doctor.
 *
 * Rooms: rooms.list {repo}, room.start {repo, mock?, preset? | config?, topic?, parallel?, turnCap?} (no preset: an empty room), room.open {repo, id},
 * room.resume, room.pause {reason?}, room.post {text, to?}, room.ask {text, doc?: {slug, version?, section?}},
 * room.review {slug, action: approve|clarify|revise, version?, section?, text?} (approve returns {version, exportPath}), room.exportDoc {slug, path}, room.resolve {id, accept, args?} (args: the human's edit),
 * room.configure {parallel?, turnCap?, quotaWarn?, quotaStop?}, room.focus {slug}, room.closeTopic {slug, why?},
 * room.raise {title}, room.add {persona, cli, model?}, room.remove {id, memo?}, room.rejoin {id}, room.doc {name, version?},
 * room.export {slug}, room.read {paths}, room.join {id, cli, model?, role?, persona?, brief?, reading?, question?, suggestion?},
 * persona.draft {line}, persona.get {key}, models.list {cli}, catalog.list {refresh?, mock?} (every model and how to run it),
 * catalog.favourite {key, on?}, catalog.used {key}, providers.get, providers.set {id, name?, env?, baseUrl?, models?, hidden?, remove?},
 * harnesses.order {order}, room.swap {id, cli, model?} (move a member or support role to another model). setup.start {channel: true} plans the open channel instead of a new one. Room events: room.event (a log entry), room.state, room.turn.start|delta|tool|end,
 * room.usage, room.support, room.assistant.delta, room.status {line}. Closing stdin pauses the room.
 *
 * Workspace and setup: workspace.open {repo} lists channels and members; setup.start {repo, mock?} begins a setup chat,
 * setup.say {text} talks in it (setup.delta, then setup.reply {text, proposal?}), and setup.create {proposal?} opens the
 * channel and returns its snapshot.
 */
export interface RpcOptions {
  /** Override transport creation (tests, playground). */
  transportFor?: (config: CouncilConfig) => TransportFor;
  assetsDir?: string;
  /** CLIs allowed for this server; default is installed and not known broken (see doctor). */
  usable?: () => CliName[];
  /** Override room transports (tests). */
  roomTransports?: TransportFactory;
  /** Delay between mock room chunks, ms (tests use 0). */
  mockDelayMs?: number;
}

/** A message's text with its pasted images, which the TUI saved under .quorum/attachments/, named by path. */
function withImages(p: any): string {
  const text = String(p.text ?? "");
  const images: string[] = Array.isArray(p.images) ? p.images.map(String) : [];
  return images.length ? `${text}${text ? "\n\n" : ""}${images.map((i) => `[image attached: ${i}]`).join("\n")}` : text;
}

/** Most log entries sent when a room is opened; older history stays on disk. */
const SNAPSHOT_EVENTS = 1500;

function snapshot(r: Room) {
  const c = r.store.config();
  return {
    id: r.id,
    dir: r.store.dir,
    name: c.name ?? "",
    topic: c.topic,
    reading: c.reading ?? [],
    state: r.state,
    agents: c.agents,
    left: c.left ?? [],
    support: c.support,
    clis: r.clis,
    digest: r.digest() ?? "",
    status: r.status().line,
    tuning: { parallel: c.parallel, turnCap: c.turnCap, quotaWarn: c.quotaWarn, quotaStop: c.quotaStop, independent: Boolean(c.independent) },
    focus: r.focus() ?? "",
    topics: r.topics(),
    docs: r.docs(),
    pending: r.pending(),
    usage: r.usageReport(),
    events: r.store.events().slice(-SNAPSHOT_EVENTS),
  };
}

const defaultTransportFor =
  (config: CouncilConfig): TransportFor =>
  (agentId) => {
    const spec = config.agents.find((a) => a.id === agentId);
    const cli = agentId === "chair" ? config.chair : spec;
    if (!cli) throw new Error(`unknown agent "${agentId}"`);
    return createTransport({ id: agentId, cli: cli.cli, model: cli.model });
  };

/** Scripted, role-aware mock agents; the persona file name picks each agent's voice. */
function mockTransportFor(config: CouncilConfig, _assetsDir?: string): TransportFor {
  return (agentId) => {
    const spec = config.agents.find((a) => a.id === agentId);
    return scriptedMock(agentId, spec?.persona ?? "chair");
  };
}

export function serve(input: Readable, output: Writable, opts: RpcOptions = {}): Promise<void> {
  const write = (msg: unknown) => output.write(JSON.stringify(msg) + "\n");
  let engine: Engine | undefined;
  let run: Awaited<ReturnType<ReturnType<typeof councilWorkflow>["createRun"]>> | undefined;
  let started = false;
  let running: Promise<unknown> = Promise.resolve();
  let room: Room | undefined;
  let setup: SetupChat | undefined;

  const needRoom = (): Room => {
    if (!room) throw new Error("no room: call room.start or room.open first");
    return room;
  };

  /** Swaps in a room and streams its events to the client. */
  const adopt = async (r: Room) => {
    if (room) await room.close();
    room = r;
    r.on((e) => write(e));
    // Opening a channel starts a sitting; the quota windows then are what this sitting is measured against.
    const m = r.clis.includes("mock") ? undefined : await meters().catch(() => undefined);
    r.startSitting(m?.harnesses.length ? Object.fromEntries(m.harnesses.map((h) => [h.cli, h.windows])) : undefined);
  };

  const transportsFor = (personaOf: (id: string) => string): TransportFactory =>
    opts.roomTransports ?? roomTransports(personaOf, opts.mockDelayMs ?? 25);

  // A room's slow jobs (the assistant's answer, a member's exit memo) run beside each other, not in the council queue.
  const side = (fn: () => Promise<unknown>) =>
    void fn().catch((e) => write({ event: "error", data: { message: e instanceof Error ? e.message : String(e) } }));

  // The assistant's model menu, from the catalog once it's built (never for mock channels). Asking
  // for it starts the build, so the first model search a real channel opens doesn't wait for it.
  const menuFor = (clis: string[]) => {
    if (clis.includes("mock")) return undefined;
    void cachedCatalog();
    return () => {
      const c = cachedCatalog();
      return c ? modelMenu(c, clis) : undefined;
    };
  };

  // Prices for members billed per token (opencode and kimi run API keys); subscriptions are quota, not money.
  const priceFor = (clis: string[]) =>
    clis.includes("mock")
      ? undefined
      : (cli: string, model?: string) => {
          if (!model) return undefined;
          const m = cachedCatalog()?.models.find((x) => x.routes.some((r) => r.harness === cli && r.id === model));
          return m?.cost && (m.cost.input || m.cost.output) ? { input: m.cost.input, output: m.cost.output, billed: METERED_CLIS.has(cli) } : undefined;
        };

  // Fills in each harness's default model where a suggestion names none (never for mock channels).
  const defaultsFor = (clis: string[]) => (clis.includes("mock") ? undefined : (cli: string) => defaultModel(cli as CliName));

  const need = (): Engine => {
    if (!engine) throw new Error("no session: call session.start first");
    return engine;
  };

  // Long operations run in the background; their progress arrives as events.
  const background = (fn: () => Promise<unknown>) => {
    running = running
      .then(fn)
      .then(
        () => {},
        (e) => write({ event: "error", data: { message: e instanceof Error ? e.message : String(e) } }),
      )
      // Tells the client the engine is free to take the next request.
      .then(() => write({ event: "idle", data: {} }));
  };

  async function handle(method: string, p: any): Promise<unknown> {
    switch (method) {
      case "session.start": {
        // A full config (from the settings drawer) wins over a preset name.
        let config = p.config ? councilFromWire(p.config, opts.assetsDir) : loadPreset(String(p.preset), opts.assetsDir);
        let substitutions: unknown[] = [];
        const mock = Boolean(p.mock);
        if (mock) config = mockify(config);
        // Injected transports (tests, playground) and mock sessions bypass real-CLI resolution.
        else if (!opts.transportFor) {
          const usable = (opts.usable ?? (() => usableClis(installedClis(), readHealth())))();
          ({ config, substitutions } = resolveAvailable(config, usable));
        }
        if (p.rounds) config.rounds = Number(p.rounds);
        if (p.protocol) config.protocol = String(p.protocol);
        if (p.pause) config.pause = p.pause;
        engine = new Engine({
          config,
          topic: String(p.topic),
          repo: String(p.repo),
          transportFor: mock ? mockTransportFor(config, opts.assetsDir) : (opts.transportFor ?? defaultTransportFor)(config),
          assetsDir: opts.assetsDir,
          illustrate: p.diagrams === false ? undefined : mock ? mockIllustrator : opts.transportFor ? undefined : buildIllustrator(cliInfo(), String(p.repo)),
        });
        engine.on((e) => write(e));
        run = await councilWorkflow(engine).createRun();
        started = false;
        return { sessionId: engine.session.id, dir: engine.session.dir, agents: config.agents.map((a) => a.id),
          substitutions,
          rounds: config.rounds,
          protocol: config.protocol,
          pause: config.pause,
        };
      }
      case "presets.list":
        return listPresets(opts.assetsDir);
      case "personas.list":
        return listPersonas(opts.assetsDir);
      case "clis.list":
        return cliInfo();
      case "presets.save": {
        const file = savePreset(String(p.name), councilFromWire(p.config, opts.assetsDir), opts.assetsDir);
        return { name: String(p.name), file };
      }
      case "council.design": {
        const topic = String(p.topic ?? "").trim();
        if (!topic) throw new Error("tell the designer what the council will work on");
        const clis = p.mock ? [{ cli: "mock" as CliName, usable: true, models: [] as string[] }] : cliInfo();
        const designer = p.mock ? { ask: mockDesigner, cli: "mock" } : realDesigner(clis, String(p.repo ?? process.cwd()));
        const d = await designCouncil(designer.ask, { topic, clis, assetsDir: opts.assetsDir });
        return { ...d, designer: designer.cli };
      }
      case "session.configure":
        return need().configure({ pause: p.pause, rounds: p.rounds });
      case "doctor": {
        // Probes spend a little quota (one tiny turn per CLI), so it only runs when asked.
        const report = await doctor();
        writeHealth(report);
        return report;
      }
      case "session.continue":
        {
          need();
          const stop = Boolean(p.stop);
          background(async () => {
            // First call starts the loop; later calls resume it from the human pause.
            const res = started
              ? await run!.resume({ step: "round", resumeData: { stop } })
              : ((started = true), await run!.start({ inputData: { done: false } }));
            if (res.status === "success") write({ event: "session.done", data: {} });
            else if (res.status === "failed") throw res.error;
          });
        }
        return {};
      case "session.end": {
        need();
        engine = undefined;
        run = undefined;
        started = false;
        return {};
      }
      case "session.steer":
        need().steer(String(p.text), p.question ? String(p.question) : undefined);
        return {};
      case "session.interject":
        {
          const e = need();
          background(() => e.interject(String(p.to), String(p.text)));
        }
        return {};
      case "session.abort":
        need().stop();
        return {};

      case "rooms.list":
        return new Workspace(String(p.repo)).channels();
      case "workspace.open": {
        const ws = new Workspace(String(p.repo));
        return { channels: ws.channels(), members: ws.members() };
      }
      case "setup.start": {
        // Planning the next steps of the open channel: the plan is applied to it.
        if (p.channel) {
          const r = needRoom();
          const c = r.store.config();
          setup = new SetupChat({
            repo: r.store.root,
            transports: transportsFor(personaIn(() => r.store.config())),
            assetsDir: opts.assetsDir,
            clis: r.clis,
            modelMenu: menuFor(r.clis), defaultModel: defaultsFor(r.clis), price: priceFor(r.clis),
            support: { ...c.support, floor: c.support.floor ?? c.support.scribe },
            room: r,
          });
          return {};
        }
        const fake = Boolean(p.mock) || Boolean(opts.roomTransports);
        const usable: CliName[] = fake ? ["mock"] : (opts.usable ?? (() => usableClis(installedClis(), readHealth())))();
        const repo = String(p.repo);
        setup = new SetupChat({
          repo,
          // Resolved lazily: during setup there's no channel yet, and afterwards it's the one setup created.
          transports: transportsFor((id) => (room ? personaIn(() => room!.store.config())(id) : id)),
          assetsDir: opts.assetsDir,
          clis: usable,
          modelMenu: menuFor(usable), defaultModel: defaultsFor(usable), price: priceFor(usable),
          support: fake ? MOCK_SUPPORT : supportFor(usable),
        });
        return {};
      }
      case "setup.say": {
        const s = setup;
        if (!s) throw new Error("no setup: call setup.start first");
        const text = withImages(p);
        if (!text.trim()) throw new Error("say something first");
        side(async () => {
          const reply = await s.say(text, (delta) => write({ event: "setup.delta", data: { delta } }));
          write({ event: "setup.reply", data: reply });
        });
        return {};
      }
      case "setup.create": {
        if (!setup) throw new Error("no setup: call setup.start first");
        if (room && setup.forRoom === room) {
          const { skipped } = await setup.apply(p.proposal ?? undefined);
          setup = undefined;
          return { ...snapshot(room), skipped };
        }
        const { room: r, skipped } = setup.create(p.proposal ?? undefined, { parallel: p.parallel ? Number(p.parallel) : undefined, turnCap: p.turnCap ? Number(p.turnCap) : undefined });
        setup = undefined;
        await adopt(r);
        return { ...snapshot(r), skipped };
      }
      case "room.start": {
        // With no preset or config the room starts empty: just the human and the assistant, who proposes members.
        let config = p.config ? councilFromWire(p.config, opts.assetsDir) : p.preset ? loadPreset(String(p.preset), opts.assetsDir) : undefined;
        let substitutions: unknown[] = [];
        const fake = Boolean(p.mock) || Boolean(opts.roomTransports);
        const usable: CliName[] = fake ? ["mock"] : (opts.usable ?? (() => usableClis(installedClis(), readHealth())))();
        if (config && p.mock) config = mockify(config);
        else if (config && !opts.roomTransports) ({ config, substitutions } = resolveAvailable(config, usable));
        const agents = config?.agents ?? [];
        const r = Room.create({
          repo: String(p.repo),
          transports: transportsFor(personaIn(() => r.store.config())),
          assetsDir: opts.assetsDir,
          clis: usable,
          modelMenu: menuFor(usable), defaultModel: defaultsFor(usable), price: priceFor(usable),
          topic: p.topic ? String(p.topic) : undefined,
          agents,
          support: fake ? MOCK_SUPPORT : supportFor(usable),
          parallel: p.parallel ? Number(p.parallel) : undefined,
          turnCap: p.turnCap ? Number(p.turnCap) : undefined,
        });
        await adopt(r);
        return { ...snapshot(r), substitutions };
      }
      case "room.open": {
        const store = RoomStore.open(String(p.repo), String(p.id));
        const fake = Boolean(opts.roomTransports) || Object.values(store.config().support).every((x) => x?.cli === "mock");
        const clis: CliName[] = fake ? ["mock"] : (opts.usable ?? (() => usableClis(installedClis(), readHealth())))();
        const r = Room.open(String(p.id), { repo: String(p.repo), transports: transportsFor(personaIn(() => store.config())), assetsDir: opts.assetsDir, clis, modelMenu: menuFor(clis), defaultModel: defaultsFor(clis), price: priceFor(clis) });
        await adopt(r);
        // A channel from before highlights gets them, in the background.
        void r.backfillHighlights();
        // About once a day, a fresh prompt-health report (model-free); flagged prompts are mailed to Quorum's developers.
        if (!process.env.VITEST && !fake) setTimeout(() => {
          try {
            autoReport();
          } catch {}
        }, 5000).unref();
        return snapshot(r);
      }
      case "room.resume":
        needRoom().resume();
        return {};
      case "room.pause":
        needRoom().pause(p.reason ? String(p.reason) : undefined);
        return {};
      case "room.post":
        return { seq: needRoom().post(withImages(p), p.to ? String(p.to) : "room", p.thread === "new" ? "new" : p.thread ? Number(p.thread) : undefined).seq };
      case "room.join": {
        const r = needRoom();
        return {
          id: await r.join({
            id: String(p.id ?? ""),
            cli: String(p.cli) as CliName,
            model: p.model ? String(p.model) : undefined,
            role: p.role ? String(p.role) : undefined,
            persona: p.persona ? String(p.persona) : undefined,
            brief: Boolean(p.brief),
            reading: Array.isArray(p.reading) ? p.reading.map(String) : undefined,
            question: p.question ? String(p.question) : undefined,
            suggestion: p.suggestion !== undefined ? Number(p.suggestion) : undefined,
          }),
        };
      }
      case "models.list":
        return listModels(String(p.cli) as CliName);
      case "catalog.list":
        return p.mock ? mockCatalog(readProviders(), readRecent()) : getCatalog(Boolean(p.refresh));
      case "catalog.favourite": {
        const key = String(p.key ?? "");
        if (!key) throw new Error("which model?");
        return updateProviders((f) => {
          f.favourites = f.favourites.filter((k) => k !== key);
          if (p.on !== false) f.favourites.unshift(key);
        });
      }
      case "catalog.used":
        if (p.key) noteRecent(String(p.key));
        return {};
      case "providers.get":
        return readProviders();
      case "providers.set": {
        const id = String(p.id ?? "").trim();
        if (!/^[\w.:-]+$/.test(id)) throw new Error("a provider id is letters, digits, dots, dashes or colons");
        const f = updateProviders((f) => {
          if (p.remove) {
            delete f.providers[id];
            return;
          }
          const cur = f.providers[id] ?? {};
          const str = (v: unknown) => (v === undefined ? undefined : String(v).trim() || undefined);
          f.providers[id] = {
            ...cur,
            ...(p.name !== undefined ? { name: str(p.name) } : {}),
            ...(p.env !== undefined ? { env: str(p.env) } : {}),
            ...(p.baseUrl !== undefined ? { baseUrl: str(p.baseUrl) } : {}),
            ...(p.models !== undefined ? { models: (Array.isArray(p.models) ? p.models : String(p.models).split(/[\s,]+/)).map(String).filter(Boolean) } : {}),
            ...(p.hidden !== undefined ? { hidden: Boolean(p.hidden) } : {}),
          };
        });
        resetCatalog();
        return f;
      }
      case "harnesses.order": {
        const order: CliName[] = Array.isArray(p.order) ? p.order.map(String) : [];
        const f = updateProviders((f) => {
          f.harnesses = [...order.filter((c) => f.harnesses.includes(c)), ...f.harnesses.filter((c) => !order.includes(c))];
        });
        resetCatalog();
        return f;
      }
      case "persona.draft":
        return needRoom().draftPersona(String(p.line ?? ""));
      case "persona.get": {
        const key = String(p.key ?? "");
        const pe = personaFor(room?.store.root ?? String(p.repo ?? process.cwd()), key, opts.assetsDir);
        return { key, role: pe.role, body: pe.body };
      }
      case "room.read":
        return needRoom().read(Array.isArray(p.paths) ? p.paths.map(String) : []);
      case "room.ask": {
        const r = needRoom();
        const text = withImages(p);
        if (!text.trim()) throw new Error("ask something first");
        const d = p.doc as { slug?: unknown; version?: unknown; section?: unknown } | undefined;
        const doc = d && typeof d.slug === "string" ? { slug: d.slug, ...(Number(d.version) ? { version: Number(d.version) } : {}), ...(typeof d.section === "string" && d.section ? { section: d.section } : {}) } : undefined;
        side(() => r.ask(text, (delta) => write({ event: "room.assistant.delta", data: { delta } }), doc));
        return {};
      }
      case "room.review": {
        const action = String(p.action);
        if (action !== "approve" && action !== "clarify" && action !== "revise") throw new Error(`unknown review action "${action}"`);
        return needRoom().review(String(p.slug), action, {
          ...(Number(p.version) ? { version: Number(p.version) } : {}),
          ...(typeof p.section === "string" && p.section ? { section: p.section } : {}),
          ...(typeof p.text === "string" ? { text: p.text } : {}),
        });
      }
      case "room.resolve": {
        const r = needRoom();
        const args: string[] | undefined = Array.isArray(p.args) ? p.args.map(String) : undefined;
        // A bad edit is refused here, so the form can say why and stay open.
        const s = r.pending().find((x) => x.id === Number(p.id));
        if (s && args && p.accept) checkEdit(s.action, s.args, args);
        side(() => r.resolve(Number(p.id), Boolean(p.accept), args));
        return {};
      }
      case "setup.read": {
        if (!setup) throw new Error("no setup: call setup.start first");
        return { dirs: (Array.isArray(p.paths) ? p.paths.map(String) : []).map((x: string) => setup!.allowRead(x)) };
      }
      case "usage.meters":
        return meters(Boolean(p.refresh));
      case "usage.report": {
        const r = needRoom();
        return { ...r.usageReport(), ...(p.project ? { project: projectScope(r.store.root) } : {}) };
      }
      case "room.web":
        needRoom().setWeb(String(p.id ?? ""), p.on !== false, "human");
        return {};
      case "room.swap":
        needRoom().swapModel(String(p.id ?? ""), String(p.cli ?? "") as CliName, p.model ? String(p.model) : undefined);
        return {};
      case "room.configure":
        return needRoom().configure({ parallel: p.parallel, turnCap: p.turnCap, quotaWarn: p.quotaWarn, quotaStop: p.quotaStop, independent: p.independent, dominance: p.dominance });
      case "room.focus":
        needRoom().setFocus(String(p.slug));
        return {};
      case "room.closeTopic":
        needRoom().closeTopic(String(p.slug), "human", p.why ? String(p.why) : undefined);
        return {};
      case "room.raise":
        return { slug: needRoom().raiseTopic(String(p.title ?? ""), "human") };
      case "room.add":
        return { id: needRoom().addMember({ persona: String(p.persona), cli: String(p.cli) as CliName, model: p.model ? String(p.model) : undefined }) };
      case "room.remove": {
        const r = needRoom();
        side(() => r.removeMember(String(p.id), p.memo !== false));
        return {};
      }
      case "room.rejoin":
        return { id: needRoom().rejoin(String(p.id)) };
      case "room.doc": {
        const r = needRoom();
        const name = String(p.name ?? "").replace(/\.md$/, "");
        const doc = r.docs().find((d) => d.slug === name);
        if (doc) {
          // An output comes with what the review screen needs: its versions, and the last reviewed one to diff against.
          const version = p.version ? Number(p.version) : doc.ready && !doc.accepted ? doc.ready : doc.version;
          const base = doc.reviewed && doc.reviewed < version ? doc.reviewed : undefined;
          return {
            name,
            text: r.store.readOutput(name, version),
            version,
            latest: doc.version,
            ...(doc.accepted ? { accepted: doc.accepted } : {}),
            ...(doc.ready ? { ready: doc.ready } : {}),
            ...(base ? { base, baseText: r.store.readOutput(name, base) } : {}),
            ...(r.briefOf(name, version) ? { brief: r.briefOf(name, version) } : {}),
            ...(r.ensureBrief(name, version) ? { briefing: true } : {}),
          };
        }
        const text = RoomStore.isDocPath(`${name}.md`) ? r.store.readDoc(`${name}.md`) : "";
        if (!text) throw new Error(`nothing called "${name}"`);
        return { name, text };
      }
      case "room.exportDoc":
        // The human typed the path, so this is their approval; exportDoc still refuses paths outside the project.
        return { path: needRoom().exportDoc(String(p.slug), String(p.path ?? "")) };
      case "room.glossary":
        // ADRs, defined terms and the channel's code names, each with a brief.
        return needRoom().glossary();
      case "room.prompt":
        // The prompt a message was written from, as markdown.
        return { text: needRoom().promptFor(Number(p.seq)) };
      case "room.improve":
        // How this channel's prompts are doing, as markdown.
        return { text: needRoom().improve() };
      case "room.highlight":
        // The card for a highlighted message, written the first time it's asked for.
        return { text: await needRoom().highlightCard(Number(p.seq)) };
      case "room.handoff":
        // The human pressed the key on the review screen, so this is their approval to send it.
        return needRoom().handoff(String(p.slug), typeof p.to === "string" && p.to.trim() ? p.to : "all", typeof p.note === "string" ? p.note : "");
      case "room.export":
        return { url: await needRoom().exportIssue(String(p.slug)) };
      default:
        throw new Error(`unknown method "${method}"`);
    }
  }

  return new Promise((resolve) => {
    createInterface({ input }).on("line", async (line) => {
      if (!line.trim()) return;
      let req: any;
      try {
        req = JSON.parse(line);
      } catch {
        return write({ error: { message: "invalid JSON" } });
      }
      try {
        write({ id: req.id, result: await handle(req.method, req.params ?? {}) });
      } catch (e) {
        write({ id: req.id, error: { message: e instanceof Error ? e.message : String(e) } });
      }
    }).on("close", async () => {
      // Closing the interface pauses the room; it resumes from disk next time.
      await Promise.all([running, room?.close()]);
      resolve();
    });
  });
}

export { loadPreset };
