#!/usr/bin/env node
// dsh-ledger：一本只增不减的记忆账。
// 账本是一行一个 JSON 的追加文件；当前状态由重放整本账得出。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FILE = process.env.LEDGER_FILE || path.join(process.cwd(), "ledger.jsonl");

function readRows() {
  if (!fs.existsSync(FILE)) return [];
  return fs
    .readFileSync(FILE, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function nowISO() {
  return new Date().toISOString();
}

function appendRow(row) {
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.appendFileSync(FILE, JSON.stringify(row) + "\n");
}

// 重放：把整本账读成当前状态。
export function replay(rows) {
  const m = new Map();
  for (const r of rows) {
    if (r.op === "add") {
      m.set(r.id, { ...r, weight: r.weight ?? 1, hits: 0, lastHit: null, void: false });
    } else if (r.op === "void") {
      const e = m.get(r.target);
      if (e) {
        e.void = true;
        e.voidWhy = r.why;
        e.voidAt = r.t;
      }
    } else if (r.op === "touch") {
      const e = m.get(r.target);
      if (e) {
        e.hits += 1;
        e.lastHit = r.t;
      }
    } else if (r.op === "progress") {
      const e = m.get(r.target);
      if (e) {
        e.gap = r.gap;
        e.lastProgress = r.t;
      }
    } else if (r.op === "settle") {
      for (const mv of r.moves || []) {
        const e = m.get(mv.id);
        if (e) {
          e.weight = mv.to;
          e.lastMove = r.t;
        }
      }
    }
  }
  return m;
}

// summary 是「以后拿什么话能找到它」的短句，不是摘要——摘要按原文压，
// 这句按检索时可能用的说法写。
export function add({ text, summary, keywords, level, src, why, weight, gap }) {
  if (!text) throw new Error("add 需要 --text");
  const id = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  appendRow({
    op: "add",
    id,
    t: nowISO(),
    level: level || "fact",
    text,
    gap: gap || "",
    summary: summary || "",
    keywords: keywords || [],
    src: src || null,
    why: why || "",
    weight: weight ?? 1,
  });
  return id;
}

// 进度：目标条目专用的追加行。只追加 gap 和依据，不动原目标。
export function progressEntry(id, gap, why) {
  const m = replay(readRows());
  if (!m.has(id)) throw new Error(`账上没有 ${id}`);
  appendRow({ op: "progress", target: id, t: nowISO(), gap: gap || "", why: why || "" });
}

// 作废：追加墓碑，原行不动。
export function voidEntry(id, why) {
  const m = replay(readRows());
  if (!m.has(id)) throw new Error(`账上没有 ${id}`);
  appendRow({ op: "void", target: id, t: nowISO(), why: why || "" });
}

const STOP = new Set([..."的了是我你他她它在有就都也和与吗呢吧啊这那什么怎么还又很太".split("")]);

// 高频组合：切出 2-gram 后别把这些当命中，否则「今天」「不是」到处撞。
const COMMON = new Set([
  "什么", "怎么", "这个", "那个", "是不", "不是", "可以", "现在", "今天", "已经", "还是",
  "就是", "没有", "一个", "我们", "你们", "他们", "因为", "所以", "但是", "如果", "然后",
  "时候", "这样", "那样", "知道", "觉得", "东西", "事情", "一直", "有点", "不错",
]);

function charsOf(s) {
  return [...String(s).toLowerCase()].filter((c) => /[\u4e00-\u9fa5a-z0-9]/.test(c) && !STOP.has(c));
}

// 查询切片：空格词原样留；中文片段再切 2-gram，让「结算什么时候跑」能撞上「结算」。
function tokensOf(q) {
  const out = new Set();
  for (const part of String(q).toLowerCase().split(/[\s,，、。？！?]+/).filter(Boolean)) {
    out.add(part);
    const cs = [...part];
    if (cs.length > 2) {
      for (let i = 0; i + 1 < cs.length; i++) {
        const g = cs[i] + cs[i + 1];
        if (!COMMON.has(g)) out.add(g);
      }
    }
  }
  return [...out];
}

// 字面近似：实字覆盖率 + 二元组 Dice。不是真语义，是「概括」之间能撞上的近似。
function sim(a, b) {
  const ca = charsOf(a);
  const cb = charsOf(b);
  if (ca.length === 0 || cb.length === 0) return 0;
  const sa = new Set(ca);
  const sb = new Set(cb);
  let inter = 0;
  for (const c of sa) if (sb.has(c)) inter++;
  const cov = inter / Math.min(sa.size, sb.size);
  const ga = new Set(ca.join("").match(/../g) || []);
  const gb = new Set(cb.join("").match(/../g) || []);
  let gi = 0;
  for (const g of ga) if (gb.has(g)) gi++;
  const dice = ga.size + gb.size === 0 ? 0 : (2 * gi) / (ga.size + gb.size);
  return 0.6 * cov + 0.4 * dice;
}

// 检索：命中只记证据（touch），不改权重。
// 两条通道：字面（关键词/原文包含）优先，意思（摘要相似度）补。
export function query(q, { summary } = {}) {
  const probe = summary || q;
  const tokens = tokensOf(q);
  const entries = [...replay(readRows()).values()].filter((e) => !e.void);
  const hits = [];
  for (const e of entries) {
    const hay = (e.text + " " + (e.keywords || []).join(" ") + " " + (e.summary || "")).toLowerCase();
    const hitTokens = tokens.filter((w) => hay.includes(w));
    // 字面分按命中片段的长度累加再归一，别让 2-gram 数量虚高。
    const literalScore = Math.min(1, hitTokens.reduce((s, w) => s + Math.min(w.length, 4), 0) / 6);
    const summarySim = sim(probe, e.summary || "");
    const ageDays = (Date.now() - Date.parse(e.t)) / 86400000;
    const decay = 1 / (1 + ageDays / 30);
    let score = 0;
    let via = null;
    if (literalScore > 0) {
      score = literalScore * e.weight * decay;
      via = "literal";
    } else if (summarySim >= 0.3) {
      score = summarySim * e.weight * decay;
      via = "summary";
    }
    if (score > 0) hits.push({ ...e, score: Number(score.toFixed(3)), via, hitWords: hitTokens });
  }
  hits.sort((a, b) => b.score - a.score);
  for (const h of hits) appendRow({ op: "touch", target: h.id, t: nowISO() });
  return hits;
}

// 结算：一天最多动一档。
export function settle(day) {
  const m = replay(readRows());
  const moves = [];
  for (const e of m.values()) {
    if (e.void || e.level === "goal") continue;
    if (e.hits >= 3 && e.weight < 3) {
      moves.push({ id: e.id, from: e.weight, to: e.weight + 1, why: "今天命中 3 次以上" });
      continue;
    }
    if (e.weight > 0 && e.hits === 0) {
      const ageHours = (Date.now() - Date.parse(e.t)) / 3600000;
      if (ageHours >= 6) moves.push({ id: e.id, from: e.weight, to: e.weight - 1, why: "满 6 小时没人再提" });
    }
  }
  appendRow({ op: "settle", t: nowISO(), day: day || nowISO().slice(0, 10), moves });
  return moves;
}

export function show() {
  return [...replay(readRows()).values()];
}

// ---- CLI ----
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      out[k] = v;
    } else out._.push(a);
  }
  return out;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const a = parseArgs(argv.slice(1));
  try {
    if (cmd === "add") {
      const id = add({
        text: a.text,
        summary: typeof a.summary === "string" ? a.summary : "",
        keywords: typeof a.keywords === "string" ? a.keywords.split(",") : [],
        level: a.level,
        src: a.src,
        why: a.why,
        weight: a.weight !== undefined ? Number(a.weight) : undefined,
        gap: typeof a.gap === "string" ? a.gap : "",
      });
      console.log(id);
    } else if (cmd === "query") {
      const hits = query(a._.join(" "), { summary: typeof a.summary === "string" ? a.summary : undefined });
      for (const h of hits) {
        console.log(`${h.id}  w=${h.weight}  [${h.via}]  ${h.text}${h.src ? `  @${h.src}` : ""}`);
      }
      if (hits.length === 0) console.log("（没有命中）");
    } else if (cmd === "progress") {
      progressEntry(a._[0], a.gap, a.why);
      console.log(`进度已记：${a._[0]}`);
    } else if (cmd === "void") {
      voidEntry(a._[0], a.why);
      console.log(`墓碑已立：${a._[0]}`);
    } else if (cmd === "settle") {
      const moves = settle();
      console.log(moves.length === 0 ? "（今天没有要动的）" : moves.map((m) => `${m.id} w${m.from}→${m.to}  ${m.why}`).join("\n"));
    } else if (cmd === "show") {
      for (const e of show()) {
        const extra = e.level === "goal" ? `  [目标] 还差：${e.gap || "（未写）"}` : "";
        console.log(`${e.id}  w=${e.weight}  hits=${e.hits}  ${e.void ? "[已作废]" : ""}${e.text}${extra}${e.src ? `  @${e.src}` : ""}`);
      }
    } else {
      console.error("用法：add | query | progress | void | settle | show");
      process.exit(2);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  }
}
