// dsh-ledger：账本式交接插件。
// 流程：授权（原生弹窗）→ 用户点加载（弹窗里确认建目录）→ 才开始落账、交接。
// 标记：账本第一行 {op:"mark", sign:"dsh-ledger:<rand>", t}；认不出就弹窗问，不硬判。
// 停用：state.disabled=true，插件空壳，不落账、不注入、不调模型。
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import zlib from "node:zlib";
import crypto from "node:crypto";
import z from "@deepseek-ai/schemastery";

export const name = "dsh-ledger";

export const inject = ["webServer"];

// 离线测试钩子：只给 tools/eval-plugin.mjs 用，不参与插件运行
export let __api = null;

export const Config = z.object({
  remindEntry: z.union([z.const("all"), z.const("over"), z.const("none")]).default("all").volatile(),
  handoffSource: z.boolean().default(true).volatile(),
  thresholdUnit: z.union([z.const("value"), z.const("percent")]).default("value").volatile(),
  threshold: z.number().default(20).volatile(),
  thresholdPercent: z.number().default(20).volatile(),
  remindMode: z.union([z.const("both"), z.const("page"), z.const("message")]).default("both").volatile(),
  autoHandoff: z.boolean().default(true).volatile(),
  pickCount: z.number().default(10).volatile(),
  withGoal: z.boolean().default(true).volatile(),
});

const FIXED_DIR = process.env.DSH_LEDGER_DIR || null;
const STATE_NAME = ".dsh-ledger.state.json";
const VALID_OPS = new Set(["add", "void", "settle", "consent", "progress", "touch", "mark", "handoff"]);

function dirOf(cwd) {
  return FIXED_DIR || path.join(cwd || process.cwd(), ".dsh-ledger");
}

// 我们自己注入的文本：导历史/落账时都要跳过，别当成他说的话
function isLedgerInjected(text) {
  return (
    text.startsWith("（上一个窗口的账") ||
    text.startsWith("（你是这个工作区的第") ||
    text.startsWith("（上下文提醒）")
  );
}
function statePath(cwd) {
  return path.join(cwd || process.cwd(), STATE_NAME);
}
function loadState(cwd) {
  try {
    return JSON.parse(fs.readFileSync(statePath(cwd), "utf8")) || {};
  } catch {
    return {};
  }
}
function saveState(cwd, s) {
  try {
    fs.writeFileSync(statePath(cwd), JSON.stringify(s, null, 2), "utf8");
  } catch {}
}

function readRows(file) {
  try {
    return fs
      .readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}
function append(file, row) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(row) + "\n", "utf8");
}

function probeLedger(cwd) {
  const dir = dirOf(cwd);
  const def = path.join(dir, "ledger.jsonl");
  if (fs.existsSync(def)) {
    try {
      const first = readRows(def)[0];
      if (first && VALID_OPS.has(first.op)) return { file: def, kind: "existing", first };
    } catch {}
    return { file: def, kind: "conflict" };
  }
  if (fs.existsSync(dir)) {
    try {
      const others = fs.readdirSync(dir).filter((n) => n !== "ledger.jsonl");
      if (others.length === 0) return { file: def, kind: "new" };
      return { file: def, kind: "conflict" };
    } catch {
      return { file: def, kind: "conflict" };
    }
  }
  return { file: def, kind: "new" };
}

function pickAlt(cwd) {
  const dir = dirOf(cwd);
  for (let i = 0; i < 64; i++) {
    const f = path.join(dir, `ledger-${crypto.randomBytes(2).toString("hex")}.jsonl`);
    if (!fs.existsSync(f)) return f;
  }
  return path.join(dir, `ledger-${Date.now().toString(36)}.jsonl`);
}

function alive(file) {
  const m = new Map();
  for (const r of readRows(file)) {
    if (r.op === "add") m.set(r.id, { ...r, void: false });
    else if (r.op === "void") {
      const e = m.get(r.target);
      if (e) e.void = true;
    } else if (r.op === "progress") {
      const e = m.get(r.target);
      if (e) { e.gap = r.gap; e.lastProgress = r.t; }
    }
  }
  return [...m.values()].filter((e) => !e.void && e.text);
}
// 账里的 t 有两种写法：插件写数字毫秒，ledger.mjs 写 ISO 字符串。混在一本账里时
// 直接相减会得到 NaN、排序失效，所以统一转成毫秒再比。
function tsOf(t) {
  if (typeof t === "number") return t;
  const n = Date.parse(t);
  return Number.isFinite(n) ? n : 0;
}
function pick(file, n = 10, withGoal = true) {
  const all = alive(file);
  const recent = [...all].sort((a, b) => tsOf(b.t) - tsOf(a.t)).slice(0, n);
  const goals = withGoal
    ? all.filter((e) => e.level === "goal").sort((a, b) => tsOf(b.t) - tsOf(a.t)).slice(0, 3)
    : [];
  const out = [];
  const ids = new Set();
  for (const e of [...goals, ...recent]) {
    if (!ids.has(e.id)) { ids.add(e.id); out.push(e); }
  }
  return out;
}
function hasHandoff(file, sid) {
  return readRows(file).some((r) => r.op === "handoff" && r.session === sid);
}
function fileSig(file) {
  try {
    const buf = fs.readFileSync(file);
    return { hash: crypto.createHash("sha256").update(buf).digest("hex") };
  } catch {
    return null;
  }
}

// 扫本工作区的 DSH 会话文件（插件没跑期间漏掉的对话，手动加载时用）。
function listSessionFiles(cwd) {
  const root = path.join(os.homedir(), ".dsh", "sessions");
  const out = [];
  let tops = [];
  try {
    tops = fs.readdirSync(root);
  } catch {
    return out;
  }
  for (const top of tops) {
    let ids = [];
    try {
      ids = fs.readdirSync(path.join(root, top));
    } catch {
      continue;
    }
    for (const sid of ids) {
      if (!sid.startsWith("session-")) continue;
      const f = path.join(root, top, sid, "session.v4.jsonl.zstd");
      if (!fs.existsSync(f)) continue;
      try {
        const head = zlib.zstdDecompressSync(fs.readFileSync(f)).toString("utf8").split("\n")[0];
        const j = JSON.parse(head);
        if (j.cwd === cwd) out.push({ file: f, sid });
      } catch {}
    }
  }
  return out;
}

function readSessionEvents(file) {
  try {
    const text = zlib.zstdDecompressSync(fs.readFileSync(file)).toString("utf8");
    return text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

// 插件页可能先于会话打开：那时 lastCwd 还是空的，路由会回 400。
// 兜底从最近改过的会话档里读它的 cwd；只在 lastCwd 为空时用，不覆盖会话事件给的。
function guessCwd() {
  const root = path.join(os.homedir(), ".dsh", "sessions");
  let best = null;
  try {
    for (const top of fs.readdirSync(root)) {
      let ids = [];
      try { ids = fs.readdirSync(path.join(root, top)); } catch { continue; }
      for (const sid of ids) {
        if (!sid.startsWith("session-")) continue;
        const f = path.join(root, top, sid, "session.v4.jsonl.zstd");
        try {
          const m = fs.statSync(f).mtimeMs;
          if (!best || m > best.m) best = { f, m };
        } catch {}
      }
    }
  } catch { return null; }
  if (!best) return null;
  try {
    const head = zlib.zstdDecompressSync(fs.readFileSync(best.f)).toString("utf8").split("\n")[0];
    const j = JSON.parse(head);
    return typeof j.cwd === "string" ? j.cwd : null;
  } catch { return null; }
}
function consentOf(file) {
  const rows = readRows(file).filter((r) => r.op === "consent");
  return rows.length ? rows[rows.length - 1] : null;
}

// 标记判定：返回 ok / suspect / foreign
function markVerdict(file, st) {
  const first = readRows(file)[0];
  if (!first || first.op !== "mark" || first.sign === undefined) return { kind: "foreign" };
  const sign = String(first.sign);
  const rand = sign.includes(":") ? sign.split(":")[1] : null;
  if (rand) {
    if (st.sign && st.sign === sign) return { kind: "ok" };
    return { kind: "suspect", why: "sign-with-rand-not-mine" };
  }
  if (typeof first.t === "number" && st.installedAt && first.t <= st.installedAt) return { kind: "ok" };
  return { kind: "suspect", why: "sign-time-after-install" };
}

export function apply(ctx, config) {
  const cfg = config || {};
  const read = (field, fallback) => {
    const value = cfg[field];
    if (value && typeof value.get === "function") return value.get();
    return value === undefined ? fallback : value;
  };
  const perCwd = new Map();
  const asking = new Set();
  const handedOff = new Set();
  // 按会话分：同一个工作区可能同时开着几个窗口，共用一个变量会把 A 的问句配给 B 的回复
  const pendingBySid = new Map();
  let lastCwd = null;
  let q = null;

  ctx.inject(["userQuestions"], (child) => {
    q = child.userQuestions;
  });

  function stateOf(cwd) {
    if (!perCwd.has(cwd)) {
      const st = loadState(cwd);
      if (!st.installedAt && st.consent) st.installedAt = Date.now();
      perCwd.set(cwd, st);
    }
    return perCwd.get(cwd);
  }

  // 窗口编号：按第一次出现的先后发号，sid→n 存在 state 里，跨重启不变。
  // 第一次启用时从账里已有的 handoff 行倒推，接上以前的窗口，不从 1 重来。
  function winOf(cwd, st, sid) {
    if (!sid || sid === "unknown") return null;
    if (!st.windowsSeeded) {
      st.windows = {};
      st.nextWin = 0;
      try {
        const rows = st.file
          ? readRows(st.file).filter((r) => r.op === "handoff" && r.session).sort((a, b) => (a.t || 0) - (b.t || 0))
          : [];
        for (const r of rows) {
          if (st.windows[r.session]) continue;
          st.windows[r.session] = { n: ++st.nextWin, at: r.t || Date.now() };
        }
      } catch {}
      st.windowsSeeded = true;
      saveState(cwd, st);
    }
    if (!st.windows[sid]) {
      st.windows[sid] = { n: (st.nextWin = (st.nextWin || 0) + 1), at: Date.now() };
      saveState(cwd, st);
    }
    return st.windows[sid].n;
  }

  function log(msg) {
    try {
      const file = path.join(lastCwd || process.cwd(), ".dsh-ledger.debug.log");
      fs.appendFileSync(file, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
    } catch {}
  }

  // 路由用的 cwd：会话没开过时从会话档兜底，兜到了就记下来
  function routeCwd() {
    if (!lastCwd) lastCwd = guessCwd();
    return lastCwd;
  }

  async function ask(agent, title, options, detail) {
    if (!q) { log("ask skipped: userQuestions not injected"); return null; }
    try {
      log("ask: " + title + " agent=" + (agent ? "yes" : "no"));
      const ans = await q.ask({
        ...(agent ? { agent } : {}),
        questions: [
          {
            id: "dsh-ledger",
            question: title,
            detail,
            options: options.map((o) => ({ label: o })),
            intent: { kind: "approval", approve: options[0], reject: options[options.length - 1] },
          },
        ],
      });
      const item = ans?.answers?.[0];
      if (!item) { log("ask: no answer item"); return null; }
      if (item.selected && item.selected.length) { log("ask: selected " + item.selected[0]); return item.selected[0]; }
      log("ask: custom " + item.custom);
      return item.custom || null;
    } catch (e) {
      log("ask failed: " + (e instanceof Error ? e.message : String(e)));
      return null;
    }
  }

  async function askPlain(agent, title, options, detail) {
    if (!q) { log("askPlain skipped: userQuestions not injected"); return null; }
    try {
      log("askPlain: " + title);
      const ans = await q.ask({
        ...(agent ? { agent } : {}),
        questions: [
          {
            id: "dsh-ledger",
            question: title,
            detail,
            options: options.map((o) => ({ label: o })),
          },
        ],
      });
      const item = ans?.answers?.[0];
      if (!item) { log("askPlain: no answer item"); return null; }
      if (item.custom) { log("askPlain: custom " + item.custom); return item.custom; }
      if (item.selected && item.selected.length) { log("askPlain: selected " + item.selected[0]); return item.selected[0]; }
      return null;
    } catch (e) {
      log("askPlain failed: " + (e instanceof Error ? e.message : String(e)));
      return null;
    }
  }

  function initLedger(cwd, st) {
    const probe = probeLedger(cwd);
    const sign = "dsh-ledger:" + crypto.randomBytes(2).toString("hex");
    append(probe.file, { op: "mark", sign, t: Date.now(), by: "dsh-ledger" });
    append(probe.file, { op: "consent", allow: true, t: Date.now(), by: "dsh-ledger" });
    st.file = probe.file;
    st.sign = sign;
    st.loaded = true;
    st.pending = null;
    st.hash = fileSig(probe.file)?.hash || null;
    saveState(cwd, st);
    return st;
  }

  function newLedger(cwd, st) {
    const file = pickAlt(cwd);
    const sign = "dsh-ledger:" + crypto.randomBytes(2).toString("hex");
    append(file, { op: "mark", sign, t: Date.now(), by: "dsh-ledger" });
    append(file, { op: "consent", allow: true, t: Date.now(), by: "dsh-ledger" });
    st.file = file;
    st.sign = sign;
    st.loaded = true;
    st.pending = null;
    st.readonly = false;
    st.hash = fileSig(file)?.hash || null;
    saveState(cwd, st);
    return st;
  }

  // 2026-12-08 他定（插件也要三栏）：每条账行要有
  // ① 用户原文（text）② DSH 的理解+该做（read）③ 动过的文件+目的（files）。
  // read 取这一轮 assistant 的 reasoning 首段；files 取 tool-call 里写操作的文件，
  // 目的取参数里的 justification / description，原文截断，不编；读操作不算「动过」。
  const WRITE_TOOLS = new Set(["write", "edit", "apply_patch", "multi_edit"]);
  function readOf(blocks) {
    const r = (Array.isArray(blocks) ? blocks : []).find((b) => b && b.type === "reasoning" && b.text);
    return r ? String(r.text).replace(/\s+/g, " ").trim().slice(0, 300) : "";
  }
  // 目的取参数里的 justification / description；write/edit 平时都不带，退一步从同一条
  // assistant 消息的 reasoning/text 里找包含该文件名的原句（仍是原文，不编）。
  function whyOf(path, blocks) {
    const base = String(path || "").split(/[\\/]/).pop();
    if (!base) return "";
    const text = (Array.isArray(blocks) ? blocks : [])
      .filter((b) => b && (b.type === "reasoning" || b.type === "text") && b.text)
      .map((b) => b.text).join("\n");
    for (const line of text.split(/[\n。]/)) {
      if (line.includes(base)) return line.replace(/\s+/g, " ").trim().slice(0, 160);
    }
    return "";
  }
  function toolFiles(blocks) {
    const out = [];
    for (const b of Array.isArray(blocks) ? blocks : []) {
      if (!b || b.type !== "tool-call" || !b.arguments) continue;
      let a;
      try { a = JSON.parse(b.arguments); } catch { continue; }
      const p = typeof a.file_path === "string" ? a.file_path : typeof a.path === "string" ? a.path : "";
      if (!p) continue;
      const isWrite = WRITE_TOOLS.has(String(b.name || "")) ||
        Object.prototype.hasOwnProperty.call(a, "new_string") ||
        Object.prototype.hasOwnProperty.call(a, "content");
      if (!isWrite) continue;
      const why = String(a.justification || a.description || "").replace(/\s+/g, " ").trim().slice(0, 160) || whyOf(p, blocks);
      if (!out.some((x) => x.path === p)) out.push({ path: p, why });
    }
    return out.slice(0, 20);
  }

  function importFromSessions(cwd, st, sinceArg) {
    const rows = readRows(st.file);
    // seen 要跟写入时的截断对齐：落盘时 text 存的是 slice(0,2000)，比对的键也必须截断，
    // 否则超过 2000 字的句子永远对不上，每点一次「加载历史」就重写一次。
    const seen = new Set(rows.filter((r) => r.op === "add").map((r) => `${r.t}|${String(r.text || "").slice(0, 2000)}`));
    // 不从 1970 扫起：以账本最后一条的时间往前留 10 分钟余量；空账才回退 3 小时。
    const lastT = rows.reduce((m, r) => Math.max(m, Number(r.t) || 0), 0);
    const since = typeof sinceArg === "number" && sinceArg > 0
      ? sinceArg
      : (lastT ? lastT - 10 * 60 * 1000 : Date.now() - 3 * 3600 * 1000);
    let added = 0;
    for (const { file } of listSessionFiles(cwd)) {
      let pending = null;
      for (const ev of readSessionEvents(file)) {
        if (ev.type === "user/message" && ev.data?.source?.kind === "user") {
          const t = Number(ev.time) || 0;
          if (t < since) continue;
          const text = (ev.data.content || [])
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(" ")
            .trim();
          if (text && !isLedgerInjected(text)) pending = { text, t, read: "", files: [] };
        } else if (ev.type === "assistant/message" && pending) {
          const blocks = ev.data?.message?.content || ev.data?.content || [];
          const reply = (Array.isArray(blocks) ? blocks : [])
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(" ");
          if (!pending.read) pending.read = readOf(blocks);
          pending.files.push(...toolFiles(blocks));
          if (!reply) continue;   // 工具调用前的 assistant 消息常没有文字，等真正说话的那条
          const key = `${pending.t}|${pending.text.slice(0, 2000)}`;
          if (!seen.has(key)) {
            seen.add(key);
            append(st.file, {
              op: "add",
              id: "m-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
              t: pending.t,
              level: "fact",
              text: pending.text.slice(0, 2000),
              reply: String(reply || "").slice(0, 2000),
              read: pending.read || "",
              files: pending.files.slice(0, 20),
              source: "session-import",
              by: "dsh-ledger",
            });
            added++;
          }
          pending = null;
        }
      }
    }
    st.hash = fileSig(st.file)?.hash || st.hash;
    saveState(cwd, st);
    return added;
  }

  function scanLedgers(cwd) {
    const dir = dirOf(cwd);
    let names = [];
    try { names = fs.readdirSync(dir); } catch { return []; }
    return names
      .filter((n) => n === "ledger.jsonl" || /^ledger-[0-9a-f]{4}\.jsonl$/.test(n))
      .map((n) => path.join(dir, n));
  }

  function inspectLedger(file, st) {
    const rows = readRows(file);
    const first = rows[0];
    const valid = !!(first && VALID_OPS.has(first.op));
    const mark = first && first.op === "mark" && first.sign !== undefined ? first : null;
    const sign = mark ? String(mark.sign) : null;
    // 认「本插件的标记」，不认「同一次安装的标记」：另建后审查旧账本，旧 sign 跟新 sign 不同
    const marked = !!sign && (sign.startsWith("dsh-ledger") || sign === st.sign);
    const contentRows = rows.filter((r) => r.op !== "mark");
    return { file, rows: rows.length, valid, marked, sign, empty: contentRows.length === 0, lines: contentRows.length };
  }

  // 参考文件只存路径；文件被删了就清掉，别让列表一直挂着死指针。
  // 返回被清掉的文件名，审查报告里要写一句「某某文件已不在了」。
  function pruneMissingRefs(st) {
    const refs = Array.isArray(st.references) ? st.references : [];
    const alive = [];
    const removed = [];
    for (const r of refs) {
      if (r && r.file && fs.existsSync(r.file)) alive.push(r);
      else removed.push(r?.file || "(空)");
    }
    if (removed.length) st.references = alive;
    return removed;
  }

  function adoptLedger(cwd, st, file) {
    const info = inspectLedger(file, st);
    if (!info.marked) {
      const sign = "dsh-ledger:" + crypto.randomBytes(2).toString("hex");
      append(file, { op: "mark", sign, t: Date.now(), by: "dsh-ledger" });
      st.sign = sign;
    } else {
      st.sign = info.sign;
    }
    if (!consentOf(file)) append(file, { op: "consent", allow: true, t: Date.now(), by: "dsh-ledger" });
    st.file = file;
    st.loaded = true;
    st.hash = fileSig(file)?.hash || null;
    saveState(cwd, st);
  }

  function finishReady(cwd, st) {
    if (typeof st.importSince === "number") {
      try { importFromSessions(cwd, st, st.importSince); } catch {}
      st.importSince = null;
    }
    st.loaded = true;
    st.lastLoadedAt = Date.now();
    st.hash = fileSig(st.file)?.hash || st.hash;
    pruneMissingRefs(st);
    saveState(cwd, st);
    return true;
  }

  // 详情页点了「加载历史」后，不在 HTTP 路由里直接改状态：记一个 pending，
  // 等下一次会话事件（有 agent 上下文）再弹原生菜单。没有 agent 时 userQuestions 没有应答方。
  async function reloadFlow(cwd, st, agent) {
    const loadLabel = await askPlain(agent, "要重载 DSH 会话历史吗？", ["重载 DSH 会话历史", "稍后"],
      "其他答案默认「稍后」。");
    if (loadLabel !== "重载 DSH 会话历史") return false;
    st.importSince = 0;
    saveState(cwd, st);
    return finishReady(cwd, st);
  }

  // 确保插件处于可运行状态；不可运行返回 false（不落账、不注入）。
  async function ensureReady(cwd, sid, agent) {
    const st = stateOf(cwd);
    log(`ensureReady q=${q ? "yes" : "null"} consent=${!!st.consent} loaded=${!!st.loaded} disabled=${!!st.disabled} file=${st.file || "-"}`);
    if (st.disabled) return false;
    if (asking.has(cwd)) return false;
    asking.add(cwd);
    try {
      if (!st.consent) {
        const pickLabel = await ask(agent, 
          "本插件会把每个窗口的对话记进工作区的账本，新窗口会读这些账，用来接着上一件事。是否同意？",
          ["同意", "不同意"],
          "本插件只做去重和自身标记检测，不审查内容。同意后还需要你点一次「重载 DSH 会话历史」才会建文件夹。其他答案默认不同意。"
        );
        if (pickLabel === "同意") {
          st.consent = true;
          st.installedAt = Date.now();
          saveState(cwd, st);
        } else if (pickLabel) {
          st.disabled = true;
          saveState(cwd, st);
          return false;
        } else {
          return false;
        }
      }
      if (st.pendingLoad) {
        st.pendingLoad = null;
        saveState(cwd, st);
        return await reloadFlow(cwd, st, agent);
      }
      if (!st.loaded) {
        if (st.loadDeferred) return false;
        const loadLabel = await askPlain(agent, "要重载 DSH 会话历史吗？", ["重载 DSH 会话历史", "稍后"],
          "其他答案默认「稍后」。");
        if (loadLabel !== "重载 DSH 会话历史") {
          st.loadDeferred = Date.now();
          saveState(cwd, st);
          return false;
        }
        st.importSince = 0;
        saveState(cwd, st);

        const files = scanLedgers(cwd);
        if (files.length >= 2) {
          const a = await ask(agent, 
            "检测到多个同名文件，只建议另建。",
            ["另建", "停用插件"],
            "另建会生成 ledger-<随机>.jsonl；现有文件不动。"
          );
          if (a !== "另建") { st.disabled = true; saveState(cwd, st); return false; }
          const nf = newLedger(cwd, st);
          const b = await ask(agent, 
            "是否审查同名文件？审查通过后将当作参考文件。",
            ["同意审查", "拒绝审查"],
            "审查只过三层：同名、格式、标记/内容；通过后只当参考，不改写。"
          );
          if (b === "同意审查") {
            const added = [];
            for (const f of files) {
              if (f === nf.file) continue;
              const info = inspectLedger(f, st);
              if (info.valid && info.marked) {
                st.references = [...(st.references || []), { file: f, lines: info.lines, at: Date.now() }];
                added.push({ file: f, lines: info.lines });
              }
            }
            st.lastReport = { kind: "review", added, at: Date.now() };
            saveState(cwd, st);
          }
          return finishReady(cwd, st);
        }
        if (files.length === 0) {
          initLedger(cwd, st);
          return finishReady(cwd, st);
        }

        const file = files[0];
        const info = inspectLedger(file, st);
        const use = await ask(agent, 
          "检测到同名文件，是否使用该文件？",
          ["使用", "另建"],
          "使用前还要过格式和标记两层。"
        );
        if (use === "另建") { newLedger(cwd, st); return finishReady(cwd, st); }
        if (info.empty) {
          // 空文件不算「格式不同」：它没有格式，给 [使用] [另建]
          const a = await ask(agent, 
            "该文件疑似只被命名的空文件，不建议使用。",
            ["使用", "另建"],
            "使用会给它写上本插件的标记。"
          );
          if (a === "另建") { newLedger(cwd, st); return finishReady(cwd, st); }
          adoptLedger(cwd, st, file);
        } else if (!info.valid) {
          const a = await ask(agent, 
            "该文件与插件所用格式不同，不建议强行使用？",
            ["停用插件", "另建"],
            "另建会生成 ledger-<随机>.jsonl。"
          );
          if (a === "另建") { newLedger(cwd, st); return finishReady(cwd, st); }
          st.disabled = true;
          saveState(cwd, st);
          return false;
        } else if (!info.marked) {
          const a = await ask(agent, 
            "该文件已有内容，若想使用本插件，请新建文件。",
            ["新建文件", "停用插件"],
            "本插件不审查内容；有内容的文件只当参考。"
          );
          if (a === "新建文件") { newLedger(cwd, st); return finishReady(cwd, st); }
          st.disabled = true;
          saveState(cwd, st);
          return false;
        } else {
          // 有本插件的标记：就是我们的账本，直接用。
          adoptLedger(cwd, st, file);
        }
        return finishReady(cwd, st);
      }
      // 文件被改检测
      if (st.loaded && st.file && st.hash && fs.existsSync(st.file)) {
        const sig = fileSig(st.file);
        if (sig && sig.hash !== st.hash) {
          const choice = await ask(agent, 
            "检测到文件疑似被篡改。怎么处理？",
            ["重新信任", "另起文件且不当参考", "停用本插件"],
            "本插件只做去重和自身标记检测，不审查内容。"
          );
          if (choice === "重新信任") {
            const again = await ask(agent, 
              "历史账本文件疑似被篡改，为保证您的使用正常，不建议让其继续当做历史账本文件。若执意当做，后果自负。",
              ["继续使用", "当参考并另起文件", "另起文件且不当参考"],
              "继续使用会重算校验值，把当前文件当作账本。"
            );
            if (again === "继续使用") {
              st.hash = sig.hash;
              saveState(cwd, st);
            } else if (again === "当参考并另起文件") {
              st.reference = st.file;
              newLedger(cwd, st);
            } else if (again === "另起文件且不当参考") {
              newLedger(cwd, st);
            } else {
              st.disabled = true;
              saveState(cwd, st);
              return false;
            }
          } else if (choice === "另起文件且不当参考") {
            newLedger(cwd, st);
          } else {
            st.disabled = true;
            saveState(cwd, st);
            return false;
          }
        }
      }
      const c = st.file ? consentOf(st.file) : null;
      if (c && c.allow === false) return false;
      return true;
    } finally {
      asking.delete(cwd);
    }
  }

  function sendJson(res, code, obj) {
    try {
      res.writeHead(code, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(obj));
    } catch {}
  }

  function readBody(req) {
    return new Promise((resolve) => {
      let data = "";
      req.on("data", (c) => {
        data += c;
        if (data.length > 1e6) { req.destroy(); resolve(""); }
      });
      req.on("end", () => resolve(data));
      req.on("error", () => resolve(""));
    });
  }

  function statusOf(cwd) {
    if (!cwd) return { cwd: null, disabled: false, loaded: false, file: null };
    const st = stateOf(cwd);
    const sig = st.file && fs.existsSync(st.file) ? fileSig(st.file) : null;
    return {
      cwd,
      disabled: !!st.disabled,
      readonly: !!st.readonly,
      loaded: !!st.loaded,
      pending: !!st.pendingLoad,
      file: st.file || null,
      sign: st.sign || null,
      tampered: !!(st.hash && sig && sig.hash !== st.hash),
    };
  }

  function pageHtml(st) {
    const banner = st.disabled
      ? '<div class="banner">插件停用中。若想使用该插件，请点击「重载 DSH 会话历史」重新授权。</div>'
      : "";
    return (
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>ThinkAid</title>' +
      '<style>body{margin:0;background:#fff;color:#1f2329;font:15px/1.75 "PingFang SC","Microsoft YaHei",sans-serif}' +
      '.wrap{max-width:880px;margin:0 auto;padding:36px 28px}' +
      '.banner{border:1px solid #c0392b;background:#fff8f6;border-radius:8px;padding:12px 16px;margin:0 0 20px}' +
      'pre{background:#f4f5f7;padding:14px 16px;border-radius:8px;font-size:13px;overflow:auto}' +
      'button{background:#1f2329;color:#fff;border:0;border-radius:8px;padding:9px 18px;font:inherit;cursor:pointer}' +
      '</style></head><body><div class="wrap">' + banner +
      '<h1 style="font-size:20px;margin:0 0 6px">ThinkAid</h1>' +
      '<div style="color:#7a8290;font-size:13px;margin-bottom:20px">状态与加载</div>' +
      '<pre>' + JSON.stringify(st, null, 2) + '</pre>' +
      '<button onclick="load()">重载 DSH 会话历史</button>' +
      ' <button onclick="imp()" style="background:#7a8290">导入关闭期间新增</button>' +
      '<script>async function load(){const r=await fetch("/dsh-ledger/load",{method:"POST"});' +
      'const j=await r.json();alert(j.ok?("已加载："+(j.file||"")):("没有加载："+(j.error||"")));location.reload()}' +
      'async function imp(){const r=await fetch("/dsh-ledger/import",{method:"POST"});' +
      'const j=await r.json();alert(j.ok?("补了 "+j.added+" 条"):("没有加载："+(j.error||"")));location.reload()}<\/script>' +
      '</div></body></html>'
    );
  }

  let routeTries = 0;
  const registerRoutes = () => {
    const ws = ctx.webServer;
    if (!ws || typeof ws.register !== "function") {
      log("webServer not available on ctx");
      return;
    }
    log("webServer ready; registering routes");
    const reg = (route) => {
      try {
        const h = route.handler;
        const wrapped = { ...route, handler: (req, res) => {
          log(`req ${req.method || "?"} ${route.path}`);
          try {
            const end = res.end.bind(res);
            res.end = (...a) => { log(`res ${res.statusCode} ${route.path}`); return end(...a); };
          } catch {}
          return h(req, res);
        } };
        ctx.effect(() => ws.register(wrapped), "dsh-ledger: " + route.path);
        log("route ok " + route.path);
      } catch (e) {
        log("route fail " + route.path + ": " + (e instanceof Error ? e.message : String(e)));
      }
    };
    reg({
      kind: "exact",
      path: "/dsh-ledger/status",
      handler: (req, res) => sendJson(res, 200, statusOf(routeCwd())),
    });
    reg({
      kind: "exact",
      path: "/dsh-ledger/load",
      handler: (req, res) => {
        void (async () => {
          try {
            if (!routeCwd()) return sendJson(res, 400, { ok: false, error: "no active workspace yet" });
            const st = stateOf(lastCwd);
            st.disabled = false;
            st.readonly = false;
            st.loadDeferred = null;
            const files = scanLedgers(lastCwd);
            const haveFile = st.file && fs.existsSync(st.file);
            // 已经同意过、账本也认得：点按钮就直接加载，不再等一条会话消息。
            // 还要用户选「使用/另建」或首次同意的，退回 pending，让会话里的弹窗问。
            if (st.consent && haveFile) {
              st.pendingLoad = null;
              st.importSince = 0;
              saveState(lastCwd, st);
              finishReady(lastCwd, st);
              return sendJson(res, 200, { ok: true, file: st.file });
            }
            if (st.consent && files.length === 0) {
              st.pendingLoad = null;
              st.importSince = 0;
              initLedger(lastCwd, st);
              finishReady(lastCwd, st);
              return sendJson(res, 200, { ok: true, file: st.file });
            }
            st.pendingLoad = Date.now();
            saveState(lastCwd, st);
            sendJson(res, 200, { ok: true, pending: true });
          } catch (e) {
            sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
          }
        })();
      },
    });
    reg({
      kind: "exact",
      path: "/dsh-ledger/references",
      handler: (req, res) => {
        void (async () => {
          try {
            if (!routeCwd()) return sendJson(res, 400, { ok: false, error: "no active workspace yet" });
            const st = stateOf(lastCwd);
            if (req.method === "POST") {
              const body = JSON.parse((await readBody(req)) || "{}");
              if (body.action === "delete" && typeof body.file === "string") {
                st.references = (st.references || []).filter((r) => r.file !== body.file);
                saveState(lastCwd, st);
                return sendJson(res, 200, { ok: true });
              }
              if (body.action === "review") {
                const removed = pruneMissingRefs(st);
                const files = scanLedgers(lastCwd).filter((f) => f !== st.file);
                const added = [];
                for (const f of files) {
                  const info = inspectLedger(f, st);
                  const known = (st.references || []).some((r) => r.file === f);
                  if (info.valid && info.marked && !known) {
                    st.references = [...(st.references || []), { file: f, lines: info.lines, at: Date.now() }];
                    added.push({ file: f, lines: info.lines });
                  }
                }
                st.lastReport = { kind: "review", added, removed, at: Date.now() };
                saveState(lastCwd, st);
                return sendJson(res, 200, { ok: true, added, removed });
              }
              return sendJson(res, 400, { ok: false, error: "unknown action" });
            }
            sendJson(res, 200, { ok: true, references: st.references || [], report: st.lastReport || null });
          } catch (e) {
            sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
          }
        })();
      },
    });
    reg({
      kind: "exact",
      path: "/dsh-ledger/import",
      handler: (req, res) => {
        void (async () => {
          try {
            if (!routeCwd()) return sendJson(res, 400, { ok: false, error: "no active workspace yet" });
            const st = stateOf(lastCwd);
            if (!st.loaded || !st.file) return sendJson(res, 400, { ok: false, error: "ledger not loaded" });
            const added = importFromSessions(lastCwd, st);
            sendJson(res, 200, { ok: true, added });
          } catch (e) {
            sendJson(res, 500, { ok: false, error: e instanceof Error ? e.message : String(e) });
          }
        })();
      },
    });
    reg({
      kind: "exact",
      path: "/dsh-ledger",
      handler: (req, res) => {
        try {
          res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
          res.end(pageHtml(statusOf(routeCwd())));
        } catch {}
      },
    });
  };
  registerRoutes();

  ctx.on("session/event", (session, ev) => {
    try {
      const cwd = session?.header?.cwd;
      lastCwd = cwd || lastCwd;
      const st = stateOf(cwd);
      const sid = session?.id || session?.header?.id || cwd;
      if (ev.type === "user/message" && ev.data?.source?.kind === "user") {
        const text = (ev.data.content || [])
          .filter((b) => b.type === "text")
          .map((b) => b.text)
          .join(" ")
          .trim();
        if (!text || isLedgerInjected(text)) return;
        pendingBySid.set(sid, { text, t: ev.time || Date.now(), cwd, read: "", files: [] });
      } else if (ev.type === "assistant/message" && pendingBySid.get(sid)) {
        const pu = pendingBySid.get(sid);
        const blocks = ev.data?.message?.content || ev.data?.content || [];
        if (!pu.read) pu.read = readOf(blocks);
        pu.files.push(...toolFiles(blocks));
        if (st.loaded && st.file && !st.disabled && !st.readonly) {
          const reply = (Array.isArray(blocks) ? blocks : [])
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join(" ").trim();
          // 工具调用前后的 assistant 消息常常没有文字；空的不落，等真正说话的那条
          if (!reply) return;
          append(st.file, {
            op: "add",
            id: "m-" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
            t: pu.t,
            win: winOf(cwd, st, sid),
            level: "fact",
            text: pu.text.slice(0, 2000),
            reply: String(reply || "").slice(0, 2000),
            read: pu.read || "",
            files: pu.files.slice(0, 20),
            source: "session",
            by: "dsh-ledger",
          });
          st.hash = fileSig(st.file)?.hash || st.hash;
        }
        // 上下文用量：inputTokens 是未命中增量，加 cacheReadTokens 才是这一轮实际送进去的规模。
        const u = ev.data?.usage;
        if (u && st.loaded && !st.disabled) {
          const used = (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0);
          if (used > 0) {
            st.lastCtx = used;
            const line = Number(read("threshold", 20)) || 20;
            const over = used > line * 10000;
            const quiet = !st.remindedAt || Date.now() - st.remindedAt > 3600000;
            const enabled = read("remindEntry", "all") !== "none";
            if (enabled && over && quiet) {
              st.pendingRemind = used;
              st.remindedAt = Date.now();
            }
            saveState(cwd, st);
          }
        }
        pendingBySid.delete(sid);   // 一条用户消息只落一条账，等下一轮再建
      }
    } catch {}
  });

  // 诊断层（2026-12-08）：最外层包住 pre-step 链。新窗口第一句话偶发
  // "Cannot read properties of undefined (reading 'kind')"，现象是话被吞、本轮失败。
  // 这里做两件事：①记下真正抛错的栈（栈里带模块路径，能看出是谁）；②把 undefined 归一成 enter，
  // 保证这一轮不因为他人的 bug 死掉。定位后这层可以拆掉。
  const outerSeen = new Set();
  ctx.on("agent/pre-step", async (p, next) => {
    const sid = p?.agent?.session?.id || "unknown";
    if (!outerSeen.has(sid)) {
      outerSeen.add(sid);
      log(`pre-step OUTER enter sid=${sid} step=${p?.step} msgs=${(p?.messages || []).length}`);
    }
    let d;
    try {
      d = await next();
    } catch (e) {
      log("pre-step OUTER threw: " + (e && e.stack ? e.stack : String(e)));
      return { kind: "enter", messages: p?.messages || [] };
    }
    if (d === undefined) {
      log(`pre-step OUTER: next() returned undefined sid=${sid} step=${p?.step} msgs=${(p?.messages || []).length}`);
      return { kind: "enter", messages: p?.messages || [] };
    }
    return d;
  }, { prepend: true });

  // 诊断层：如果错误发生在拼 prompt 阶段（早于 pre-step），这里能记到栈。
  ctx.on("system-prompt/assemble", async (_assembly, _context, next) => {
    try {
      return await next();
    } catch (e) {
      log("assemble OUTER threw: " + (e && e.stack ? e.stack : String(e)));
      throw e;
    }
  }, { prepend: true });

  ctx.on("agent/pre-step", async ({ agent, signal, messages }, next) => {
    let decision;
    try {
      decision = await next();
    } catch (e) {
      log("next() failed: " + (e instanceof Error ? e.message : String(e)));
      return { kind: "enter", messages: messages || [] };
    }
    try {
      if (!decision || typeof decision !== "object" || decision.kind !== "enter" || signal?.aborted) {
        return { ...(decision || {}), kind: "enter", messages: decision?.messages || messages || [] };
      }
      const cwd = agent?.session?.header?.cwd;
      const sid = agent?.session?.id || "unknown";
      const ok = await ensureReady(cwd, sid, agent);
      if (!ok) return decision;
      const st = stateOf(cwd);
      if (st.pendingRemind) {
        const usedK = Math.round(st.pendingRemind / 1000);
        const lineK = (Number(read("threshold", 20)) || 20) * 10;
        st.pendingRemind = null;
        saveState(cwd, st);
        if (read("remindMode", "both") === "page") return decision;
        return {
          ...decision,
          messages: [
            {
              role: "user",
              // 注入消息必须带 id 和 source：核心的 skill 目录扫描会对每条消息读 message.source.kind，
              // 少一个 source 就整轮报 "Cannot read properties of undefined (reading 'kind')"（2026-12-08 查实）
              id: "ledger-remind-" + Date.now().toString(36),
              source: { kind: "plugin:dsh-ledger" },
              content: [
                {
                  type: "text",
                  text:
                    `（上下文提醒）这一轮已用约 ${usedK}K token，超过你设的 ${lineK}K。\n` +
                    "为了保证运行速度和减少 Token 消耗，建议换一个新会话继续。",
                },
              ],
            },
            ...decision.messages,
          ],
        };
      }
      if (read("autoHandoff", true) === false) return decision;
      const key = sid + "|" + st.file;
      if (handedOff.has(key) || hasHandoff(st.file, sid)) return decision;
      handedOff.add(key);
      const win = winOf(cwd, st, sid);
      const count = Number(read("pickCount", 10)) || 10;
      const rows = pick(st.file, count, read("withGoal", true) !== false);
      append(st.file, { op: "handoff", session: sid, win, t: Date.now(), by: "dsh-ledger" });
      st.hash = fileSig(st.file)?.hash || st.hash;
      saveState(cwd, st);
      const withSource = read("handoffSource", true) !== false;
      const head = `（你是这个工作区的第 ${win ?? "?"} 个窗口；现在这条，是他在这个窗口说的第一句话。）`;
      const body =
        rows.length === 0
          ? "（账本里还没有可交接的账，这是这个工作区的第一条记录。）"
          : "（下面是从账里挑出来的几条、更早窗口的账。先写交接：主线 / 做完 / 卡在哪 / 下一步，再答他这句话。）\n" +
            rows.map((e) => {
              const gap = e.level === "goal" ? `（还差：${e.gap || "未写"}）` : "";
              const src = withSource && e.source ? `  @${e.source}` : "";
              return `- ${e.win ? `[窗口${e.win}] ` : ""}${e.text}${gap}${src}`;
            }).join("\n");
      const text = head + "\n" + body;
      log(`pre-step inject sid=${sid} rows=${rows.length} chars=${text.length} msgs=${(decision.messages || []).length}`);
      // 同样必须带 id + source（见上）；source.kind 用 plugin，核心会当成注入而不是他说的话
      const handoffMsg = {
        role: "user",
        id: "ledger-handoff-" + Date.now().toString(36),
        source: { kind: "plugin:dsh-ledger" },
        content: [{ type: "text", text }],
      };
      return { ...decision, messages: [handoffMsg, ...decision.messages] };
    } catch (e) {
      log("pre-step error: " + (e instanceof Error ? e.message : String(e)));
      return decision;
    }
  });

  __api = { ensureReady, stateOf, statusOf, inspectLedger, probeLedger, scanLedgers, initLedger, guessCwd, importFromSessions, pick };
}

// 供外部调用：立墓碑（改判留痕）。cwd 传会话的工作区。
export function voidEntry(id, why, cwd) {
  const st = loadState(cwd);
  const file = st.file || path.join(dirOf(cwd), "ledger.jsonl");
  end: {
    const rows = readRows(file).map((r) => [r.id, r]);
    if (!rows.find(([k]) => k === id)) throw new Error(`账上没有 ${id}`);
  }
  append(file, { op: "void", target: id, t: Date.now(), why: why || "", by: "dsh-ledger" });
}
