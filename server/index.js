// Local-only server: reads and writes the three notes files and relays prompts to Claude Code.
// Binds to 127.0.0.1 so nothing on the network can reach it.
import express from "express";
import { readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import os from "node:os";

const NOTES_DIR = process.env.NOTES_DIR || path.join(os.homedir(), "notes");
const CLAUDE_BIN = path.join(os.homedir(), ".local", "bin", "claude");
const MAX_TOP_ITEMS = 3;
const FILES = {
  todo: "todo.md",
  backlog: "backlog.md",
  pending: "pending.md",
};

// Set to true when a list is saved; "clear done" needs all three true.
const touched = { todo: false, backlog: false, pending: false };

const app = express();
app.use(express.json({ limit: "256kb" }));

// ---- parsing / serialising ------------------------------------------------
// Top-level item:  "- text"   (todo: "- [ ] text" / "- [x] text")
// Sub-item:        "  - text" (any indent of 2+ spaces)
// Pending items:   "- item | pending on: thing"

function parseList(list, raw) {
  const items = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const top = line.match(/^- (.*)$/);
    const sub = line.match(/^\s{2,}- (.*)$/);
    if (top) {
      let text = top[1].trim();
      const item = { text, subs: [] };
      if (list === "todo") {
        const box = text.match(/^\[( |x|X)\]\s*(.*)$/);
        item.done = box ? box[1].toLowerCase() === "x" : false;
        item.text = box ? box[2] : text;
      }
      if (list === "pending") {
        const [a, ...rest] = text.split("|");
        item.text = a.trim();
        item.waitingOn = rest.join("|").replace(/^\s*pending on:\s*/i, "").trim();
      }
      items.push(item);
    } else if (sub && items.length) {
      items[items.length - 1].subs.push(sub[1].trim());
    }
  }
  return items;
}

function serialiseList(list, items) {
  const out = [];
  for (const it of items) {
    if (list === "todo") out.push(`- [${it.done ? "x" : " "}] ${it.text}`);
    else if (list === "pending") out.push(`- ${it.text} | pending on: ${it.waitingOn ?? ""}`.trimEnd());
    else out.push(`- ${it.text}`);
    for (const s of it.subs ?? []) out.push(`  - ${s}`);
  }
  return out.join("\n") + (out.length ? "\n" : "");
}

async function readList(list) {
  let raw = "";
  try {
    raw = await readFile(path.join(NOTES_DIR, FILES[list]), "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  return parseList(list, raw);
}

async function writeList(list, items) {
  // Only todo is capped; backlog and pending can grow without limit.
  if (list === "todo" && items.length > MAX_TOP_ITEMS) {
    const e = new Error(`todo can hold at most ${MAX_TOP_ITEMS} items`);
    e.status = 400;
    throw e;
  }
  await writeFile(path.join(NOTES_DIR, FILES[list]), serialiseList(list, items), "utf8");
  touched[list] = true;
}

function validList(name) {
  return Object.prototype.hasOwnProperty.call(FILES, name);
}

const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    res.status(err.status ?? 500).json({ error: err.message });
  }
};

// ---- routes ---------------------------------------------------------------

app.get("/api/lists", wrap(async (_req, res) => {
  const lists = {};
  for (const name of Object.keys(FILES)) lists[name] = await readList(name);
  res.json({ lists, touched, max: MAX_TOP_ITEMS });
}));

// Replace one list with the items the client sends (validated server-side).
app.put("/api/lists/:name", wrap(async (req, res) => {
  if (!validList(req.params.name)) return res.status(404).json({ error: "unknown list" });
  const items = Array.isArray(req.body?.items) ? req.body.items : null;
  if (!items) return res.status(400).json({ error: "items must be an array" });
  await writeList(req.params.name, items);
  res.json({ ok: true, count: items.length });
}));

// Remove checked todo items. Allowed only when all three lists were updated since the last clear.
app.post("/api/todo/clear-done", wrap(async (_req, res) => {
  if (!Object.values(touched).every(Boolean)) {
    return res.status(409).json({ error: "Update todo, backlog and pending before clearing done items." });
  }
  const todo = await readList("todo");
  await writeList("todo", todo.filter((it) => !it.done));
  for (const k of Object.keys(touched)) touched[k] = false;
  res.json({ ok: true });
}));

// ---- Claude prompt: answers plus proposed list changes ---------------------
// Claude has all tools off, so it cannot write. It replies with JSON: an answer and a list of
// operations. This server validates the operations and applies them, all or nothing.

const LISTS = ["todo", "backlog", "pending"];

function describeLists(lists) {
  return LISTS.map((name) => {
    const body = lists[name].map((it, i) => {
      const head =
        name === "todo" ? `[${i}] [${it.done ? "x" : " "}] ${it.text}`
        : name === "pending" ? `[${i}] ${it.text} | pending on: ${it.waitingOn ?? ""}`
        : `[${i}] ${it.text}`;
      return [head, ...(it.subs ?? []).map((s) => `      - ${s}`)].join("\n");
    }).join("\n");
    return `--- ${FILES[name]} ---\n${body || "(empty)"}`;
  }).join("\n\n");
}

const cleanText = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
const cleanSubs = (v) => (Array.isArray(v) ? v.map(cleanText).filter(Boolean) : null);

class OpError extends Error {
  constructor(message) { super(message); this.status = 400; }
}

// Build the new contents of every list from the operations, without writing anything.
// update/remove use the index shown to Claude, and must echo the item's current text in "match"
// so a list that changed since the question was asked is rejected rather than edited wrongly.
function planChanges(lists, ops) {
  const plan = Object.fromEntries(LISTS.map((n) => [n, { updates: new Map(), removes: new Set(), adds: [] }]));
  const summary = [];

  for (const op of ops) {
    const name = op?.list;
    if (!LISTS.includes(name)) throw new OpError(`unknown list "${name}"`);
    const p = plan[name];

    if (op.op === "add") {
      const text = name === "pending" ? cleanText(op.text).replace(/\|/g, "/") : cleanText(op.text);
      if (!text) throw new OpError(`add to ${name} needs text`);
      const item = { text, subs: cleanSubs(op.subs) ?? [] };
      if (name === "todo") item.done = op.done === true;
      if (name === "pending") item.waitingOn = cleanText(op.waitingOn).replace(/\|/g, "/");
      p.adds.push(item);
      summary.push(`Added to ${name}: ${text}`);
      continue;
    }

    if (op.op !== "update" && op.op !== "remove") throw new OpError(`unknown op "${op.op}"`);
    const i = op.index;
    const current = Number.isInteger(i) ? lists[name][i] : undefined;
    if (!current) throw new OpError(`${name} has no item ${i}`);
    if (cleanText(op.match) !== current.text) {
      throw new OpError(`${name} item ${i} is now "${current.text}", not "${op.match}". Nothing was changed; ask again.`);
    }
    if (p.removes.has(i)) throw new OpError(`${name} item ${i} is changed after being removed`);

    if (op.op === "remove") {
      p.removes.add(i);
      p.updates.delete(i);
      summary.push(`Removed from ${name}: ${current.text}`);
    } else {
      const prev = p.updates.get(i) ?? current;
      const next = { ...prev };
      if (op.text !== undefined) next.text = cleanText(op.text);
      if (op.subs !== undefined) next.subs = cleanSubs(op.subs) ?? [];
      if (name === "todo" && op.done !== undefined) next.done = op.done === true;
      if (name === "pending" && op.waitingOn !== undefined) next.waitingOn = cleanText(op.waitingOn).replace(/\|/g, "/");
      if (!next.text) throw new OpError(`${name} item ${i} would have no text`);
      p.updates.set(i, next);
      summary.push(`Updated in ${name}: ${next.text}`);
    }
  }

  const result = {};
  for (const name of LISTS) {
    const p = plan[name];
    if (!p.adds.length && !p.updates.size && !p.removes.size) continue;
    const kept = lists[name]
      .map((it, i) => (p.removes.has(i) ? null : p.updates.get(i) ?? it))
      .filter(Boolean);
    result[name] = [...kept, ...p.adds];
    if (name === "todo" && result[name].length > MAX_TOP_ITEMS) {
      throw new OpError(`todo can hold at most ${MAX_TOP_ITEMS} items; this change would make ${result[name].length}. Nothing was changed.`);
    }
  }
  return { result, summary };
}

// Claude's reply should be a JSON object. If it is not, show the text and change nothing.
function parseReply(out) {
  const start = out.indexOf("{");
  const end = out.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const obj = JSON.parse(out.slice(start, end + 1));
      return {
        answer: String(obj.answer ?? "").trim(),
        operations: Array.isArray(obj.operations) ? obj.operations : [],
      };
    } catch { /* fall through */ }
  }
  return { answer: out.trim(), operations: [] };
}

const ASK_INSTRUCTIONS = `You are answering inside a local notes app with three lists: todo (at most ${MAX_TOP_ITEMS} top-level items), backlog, and pending.
Answer the user's question. If the user asks you to add, change, tick, move, or remove items, describe that in "operations". You cannot write files; the app applies the operations.
To make an item a link, write its text as [label](https://example.com) or as a bare https URL.

Reply with ONLY a JSON object, no other text, in this shape:
{"answer": "<your reply to the user, plain text>", "operations": [ ... ]}

Operations. Use the [n] index numbers shown below, and copy the item's current text exactly into "match":
- {"op":"add","list":"todo"|"backlog"|"pending","text":"...","subs":["..."],"done":false,"waitingOn":"..."}   ("done" for todo only, "waitingOn" for pending only)
- {"op":"update","list":"...","index":n,"match":"<current text of item n>", ...fields to change: "text", "subs" (full replacement list), "done" (todo), "waitingOn" (pending)}
- {"op":"remove","list":"...","index":n,"match":"<current text of item n>"}
Use "operations": [] when the user is only asking a question. Only make changes the user asked for. Moving an item between lists means a remove plus an add.`;

// Ask Claude. Claude gets the current lists with their indexes and has all tools disabled.
app.post("/api/ask", wrap(async (req, res) => {
  const question = String(req.body?.prompt ?? "").slice(0, 4000);
  if (!question.trim()) return res.status(400).json({ error: "prompt is empty" });

  const lists = {};
  for (const name of LISTS) lists[name] = await readList(name);

  const prompt =
    ASK_INSTRUCTIONS + "\n\n" +
    describeLists(lists) +
    `\n\n--- Question ---\n${question}`;

  const child = spawn(CLAUDE_BIN, ["-p", prompt, "--tools", ""], { cwd: os.tmpdir() });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.on("close", async (code) => {
    if (code !== 0) {
      return res.status(500).json({ error: err.trim() || `claude exited with code ${code}` });
    }
    const { answer, operations } = parseReply(out);
    if (operations.length === 0) return res.json({ answer, applied: [] });
    try {
      const { result, summary } = planChanges(lists, operations);
      for (const name of Object.keys(result)) await writeList(name, result[name]);
      res.json({ answer, applied: summary });
    } catch (e) {
      // Keep the answer and report why the changes were not made.
      res.json({ answer, applied: [], error: e.message });
    }
  });
  child.on("error", (e) => res.status(500).json({ error: e.message }));
}));

app.listen(5174, "127.0.0.1", () => {
  console.log(`notes server on http://127.0.0.1:5174, reading ${NOTES_DIR}`);
});
