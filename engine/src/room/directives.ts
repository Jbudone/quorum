import { RoomStore } from "./store.js";

/**
 * Support roles (assistant, Chair) answer in prose and end with action lines:
 *
 *   >> focus: caching | the storage question is settled
 *
 * Plain text works on every CLI, including ones that can't be given tools.
 */
export interface Directive {
  verb: string;
  args: string[];
  why: string;
}

const LINE = /^\s*>>\s*([a-z-]+)\s*:\s*(.*)$/i;
const TEXT_VERBS = new Set(["steer", "pause", "raise"]);

/** Splits a reply into its prose and its action lines. Unknown verbs are dropped. */
export function parseDirectives(text: string, verbs: readonly string[]): { prose: string; directives: Directive[] } {
  const prose: string[] = [];
  const directives: Directive[] = [];
  for (const line of text.split("\n")) {
    const m = LINE.exec(line);
    if (!m) {
      prose.push(line);
      continue;
    }
    const verb = m[1].toLowerCase();
    if (!verbs.includes(verb)) continue;
    const [body, ...why] = m[2].split("|");
    // Free-text verbs keep their body whole; the rest are space-separated words (ids, slugs, numbers).
    const args = TEXT_VERBS.has(verb) ? [body.trim()] : body.trim().split(/\s+/).filter(Boolean);
    directives.push({ verb, args, why: why.join("|").trim() });
  }
  return { prose: prose.join("\n").trim(), directives };
}

/**
 * Multi-line action blocks: a header line, the body, and a closing `>> end`:
 *
 *   >> write: research-plan | first version
 *   ...the whole document...
 *   >> end
 *
 * Returns the reply with the blocks taken out, and the blocks.
 */
export function parseBlocks(text: string, verbs: readonly string[]): { rest: string; blocks: Directive[] } {
  const rest: string[] = [];
  const blocks: Directive[] = [];
  let open: { d: Directive; body: string[] } | undefined;
  for (const line of text.split("\n")) {
    if (open) {
      if (/^\s*>>\s*end\s*$/i.test(line)) {
        blocks.push({ ...open.d, args: [...open.d.args, open.body.join("\n").trim()] });
        open = undefined;
      } else open.body.push(line);
      continue;
    }
    const m = LINE.exec(line);
    if (m && verbs.includes(m[1].toLowerCase())) {
      const [head, ...tail] = m[2].split("|").map((x) => x.trim());
      open = { d: { verb: m[1].toLowerCase(), args: [head, ...tail.slice(0, -1)], why: tail.at(-1) ?? "" }, body: [] };
      if (tail.length === 0) open.d.args = [head];
      continue;
    }
    rest.push(line);
  }
  // A block left open runs to the end of the reply.
  if (open) blocks.push({ ...open.d, args: [...open.d.args, open.body.join("\n").trim()] });
  return { rest: rest.join("\n"), blocks };
}

/**
 * The scribe answers with whole files:
 *
 *   === decisions.md ===
 *   ...full new contents...
 *
 * Only paths the store accepts as docs are kept; anything else is ignored.
 */
export function parseFileBlocks(text: string): { path: string; text: string }[] {
  const out: { path: string; text: string }[] = [];
  let cur: { path: string; lines: string[] } | undefined;
  const flush = () => {
    if (cur && RoomStore.isDocPath(cur.path)) out.push({ path: cur.path, text: cur.lines.join("\n").trim() });
  };
  for (const line of text.split("\n")) {
    const m = /^===\s*(?:docs\/)?(\S+?)\s*===\s*$/.exec(line);
    if (m) {
      flush();
      cur = { path: m[1], lines: [] };
    } else cur?.lines.push(line);
  }
  flush();
  return out;
}

export const CHAIR_VERBS = ["accept", "nudge", "raise", "focus", "close"] as const;
export const ASSISTANT_VERBS = ["steer", "add", "hire", "swap", "remove", "focus", "close", "parallel", "pause", "export", "withdraw", "read", "web"] as const;
/** Assistant actions that carry a multi-line body, closed by `>> end`. */
export const ASSISTANT_BLOCKS = ["write", "mail"] as const;

/** A short id members, documents and topics go by: a letter or digit, then letters, digits and dashes. */
const ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const fields = (why: string) => why.split("|").map((x) => x.trim());

/**
 * Checks one action line's shape against what the engine can act on, so a malformed one is flagged
 * (in the improvement report) instead of silently dropped. Only the shape: whether the member or
 * CLI exists is the engine's to say, which knows the room.
 */
export function directiveProblem(d: Directive): string | undefined {
  const id = (s?: string) => ID.test((s ?? "").toLowerCase());
  const need = (ok: boolean, what: string) => (ok ? undefined : `>> ${d.verb} needs ${what}`);
  switch (d.verb) {
    // Free-text verbs.
    case "steer":
    case "pause":
    case "raise":
      return need(Boolean(d.args[0]), "its text");
    case "add":
      return need(d.args.length >= 2 && id(d.args[0]), "a member and a cli, like '>> add: kim codex'");
    case "hire":
      return id(d.args[0]) && fields(d.why).length >= 4 && fields(d.why).slice(0, 3).every(Boolean)
        ? undefined
        : ">> hire needs: id | cli model | role | persona | why";
    case "swap":
      return id(d.args[0]) && fields(d.why)[0] ? undefined : ">> swap needs: member | cli model | why";
    case "remove":
    case "nudge":
    case "web":
      return need(id(d.args[0]), "a member");
    case "focus":
    case "close":
      return need(id(d.args[0]), "a topic slug");
    case "parallel":
      return need(/^\d+$/.test(d.args[0] ?? ""), "a number");
    case "export":
      return id(d.args[0]) && fields(d.why)[0] ? undefined : ">> export needs: doc | path in the project | why";
    case "withdraw": {
      const nums = (d.args[0] ?? "").split(/[,\s]+/).filter(Boolean);
      return need(nums.length > 0 && nums.every((x) => /^#?\d+$/.test(x)), "suggestion numbers");
    }
    case "read":
      return need(Boolean(d.args[0]), "a folder");
    case "accept":
      return need(id(d.args[0]) && /^v\d+$/i.test(d.args[1] ?? ""), "a doc and version, like '>> accept: plan v2'");
    default:
      return undefined;
  }
}
