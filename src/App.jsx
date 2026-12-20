import { useCallback, useEffect, useRef, useState } from "react";

const MAX = 3;

// Item text may contain links, stored in the .md file as "[label](https://url)" or as a bare URL.
// Only http, https and mailto links are made clickable; anything else is shown as plain text.
const LINK_PATTERN = /\[([^\]]+)\]\(([^)\s]+)\)|(https?:\/\/[^\s<>()]*[^\s<>().,;:!?])/g;

function safeHref(url) {
  try {
    const u = new URL(url);
    return ["http:", "https:", "mailto:"].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

// The text with link syntax removed, for labels and aria-labels.
function plainText(text) {
  return text.replace(LINK_PATTERN, (_m, label, _url, bare) => label ?? bare);
}

// A single click on a link waits briefly before opening it, so that a double-click on the
// link can edit the item instead. A double-click cancels the pending open.
let pendingOpen = null;
function cancelPendingOpen() {
  clearTimeout(pendingOpen);
  pendingOpen = null;
}

function openLink(e) {
  if (e.metaKey || e.ctrlKey || e.shiftKey) return; // modified clicks keep the browser's behaviour
  if (e.detail === 0) return; // keyboard activation opens straight away
  e.preventDefault();
  if (e.detail !== 1) return; // second click of a double-click: do nothing
  const href = e.currentTarget.href;
  cancelPendingOpen();
  pendingOpen = setTimeout(() => window.open(href, "_blank", "noopener,noreferrer"), 250);
}

function LinkedText({ text }) {
  const nodes = [];
  let last = 0;
  for (const m of text.matchAll(LINK_PATTERN)) {
    if (m.index > last) nodes.push(text.slice(last, m.index));
    const [whole, label, url, bare] = m;
    const href = safeHref(url ?? bare);
    if (href) {
      nodes.push(
        <a key={m.index} href={href} target="_blank" rel="noopener noreferrer" title={href} onClick={openLink}>
          {label ?? bare}
        </a>
      );
    } else {
      nodes.push(whole);
    }
    last = m.index + whole.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

async function api(path, options) {
  const res = await fetch(path, options);
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body;
}

export default function App() {
  const [lists, setLists] = useState({ todo: [], backlog: [], pending: [] });
  const [touched, setTouched] = useState({ todo: false, backlog: false, pending: false });
  const [error, setError] = useState("");
  const [prompt, setPrompt] = useState("");
  const [answer, setAnswer] = useState("");
  const [applied, setApplied] = useState([]);
  const [askError, setAskError] = useState("");
  const [asking, setAsking] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api("/api/lists");
      setLists(data.lists);
      setTouched(data.touched);
      setError("");
    } catch (e) {
      setError(e.message);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  // Save one list, then reload from disk so the screen matches the file.
  async function save(name, items) {
    try {
      await api(`/api/lists/${name}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items }),
      });
      await load();
    } catch (e) {
      setError(e.message);
    }
  }

  // Move a backlog item, with its sub-items, to the end of the todo list.
  // The todo save runs first: if it is refused (todo full), the backlog is left alone.
  async function moveToTodo(index) {
    const item = lists.backlog[index];
    if (!item) return;
    try {
      await api("/api/lists/todo", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: [...lists.todo, { text: item.text, subs: [...(item.subs ?? [])], done: false }] }),
      });
      await api("/api/lists/backlog", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ items: lists.backlog.filter((_, j) => j !== index) }),
      });
      await load();
    } catch (e) {
      setError(e.message);
      await load();
    }
  }

  async function clearDone() {
    try {
      await api("/api/todo/clear-done", { method: "POST" });
      await load();
    } catch (e) {
      setError(e.message);
    }
  }

  async function ask(e) {
    e.preventDefault();
    if (!prompt.trim()) return;
    setAsking(true);
    setAnswer("");
    setApplied([]);
    setAskError("");
    try {
      const data = await api("/api/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt }),
      });
      setAnswer(data.answer);
      setApplied(data.applied ?? []);
      if (data.error) setAskError(data.error);
    } catch (err) {
      setAnswer(`Error: ${err.message}`);
    } finally {
      setAsking(false);
      // Changes Claude made were written to the files; reload so the columns match.
      await load();
    }
  }

  const allTouched = Object.values(touched).every(Boolean);

  return (
    <div className="app">
      <header className="top">
        <h1>Notes</h1>
        <button
          className="danger"
          disabled={!allTouched}
          title={allTouched ? "Remove checked todo items" : "Update todo, backlog and pending first"}
          onClick={clearDone}
        >
          Remove done todos
        </button>
      </header>

      {error && <div className="error" role="alert">{error}</div>}

      <div className="columns">
        <Column title="Todo" count={lists.todo.length} max={MAX}>
          <ItemList
            name="todo"
            items={lists.todo}
            onChange={(items) => save("todo", items)}
            checkbox
            placeholder="New todo"
          />
        </Column>

        <Column title="Backlog" count={lists.backlog.length}>
          <ItemList
            name="backlog"
            items={lists.backlog}
            onChange={(items) => save("backlog", items)}
            placeholder="New backlog item"
            onMove={moveToTodo}
            canMove={lists.todo.length < MAX}
          />
        </Column>

        <Column title="Pending" count={lists.pending.length}>
          <PendingTable items={lists.pending} onChange={(items) => save("pending", items)} />
        </Column>
      </div>

      <section className="ask">
        <form onSubmit={ask}>
          <label htmlFor="prompt">Ask Claude about your lists, or ask it to change them</label>
          <textarea
            id="prompt"
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder="e.g. What should I do first today? Or: move 'call the bank' from backlog to todo"
          />
          <button type="submit" disabled={asking || !prompt.trim()}>
            {asking ? "Thinking…" : "Ask"}
          </button>
        </form>
        {answer && <pre className="answer">{answer}</pre>}
        {applied.length > 0 && (
          <ul className="applied" aria-label="Changes applied">
            {applied.map((line, i) => <li key={i}>{line}</li>)}
          </ul>
        )}
        {askError && <div className="error" role="alert">{askError}</div>}
      </section>
    </div>
  );
}

function Column({ title, count, max, children }) {
  return (
    <section className="column">
      <h2>
        {title} <span className="count">{max ? `${count}/${max}` : count}</span>
      </h2>
      {children}
    </section>
  );
}

// Shows the text (with links). Double-click to edit: Enter or leaving the box saves, Escape cancels.
// Empty text is not saved, so an item cannot be blanked by accident.
const noPipes = (s) => s.replace(/\|/g, "/"); // "|" separates the pending fields in the file

function EditableText({ value, onSave, transform = (s) => s, className = "" }) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const finished = useRef(false);

  function start() {
    cancelPendingOpen();
    finished.current = false;
    setDraft(value);
    setEditing(true);
  }

  function finish(save) {
    if (finished.current) return;
    finished.current = true;
    setEditing(false);
    const next = transform(draft.replace(/\s+/g, " ").trim());
    if (save && next && next !== value) onSave(next);
  }

  if (editing) {
    return (
      <input
        className="edit-input"
        autoFocus
        value={draft}
        aria-label="Edit item"
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") finish(true);
          if (e.key === "Escape") finish(false);
        }}
        onBlur={() => finish(true)}
      />
    );
  }
  return (
    <span
      className={["editable", className].filter(Boolean).join(" ")}
      title="Double-click to edit"
      onDoubleClick={start}
    >
      <LinkedText text={value} />
    </span>
  );
}

// Reordering for one list. Drag the ⠿ handle onto another row, or focus the handle and press
// up or down arrow. The new order is saved through onChange, like any other edit.
function useReorder(name, items, onChange) {
  const [from, setFrom] = useState(null);
  const [over, setOver] = useState(null);

  function moveTo(src, dest) {
    if (src === dest || dest < 0 || dest >= items.length) return;
    const next = [...items];
    const [moved] = next.splice(src, 1);
    next.splice(dest, 0, moved);
    onChange(next);
  }

  return {
    dropClass(i) {
      if (from === null || over !== i || from === i) return "";
      return i > from ? "drop-below" : "drop-above";
    },
    rowProps(i) {
      return {
        onDragOver(e) {
          if (from === null) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "move";
          setOver(i);
        },
        onDrop(e) {
          e.preventDefault();
          if (from !== null) moveTo(from, i);
          setFrom(null);
          setOver(null);
        },
      };
    },
    handleProps(i) {
      return {
        role: "button",
        tabIndex: 0,
        draggable: true,
        "aria-label": "Drag to reorder, or press up or down arrow",
        "data-reorder": name,
        "data-index": i,
        onDragStart(e) {
          setFrom(i);
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData("text/plain", String(i));
          const row = e.currentTarget.closest("li, tr");
          if (row) e.dataTransfer.setDragImage(row, 0, 0);
        },
        onDragEnd() {
          setFrom(null);
          setOver(null);
        },
        onKeyDown(e) {
          if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
          e.preventDefault();
          const dest = i + (e.key === "ArrowUp" ? -1 : 1);
          if (dest < 0 || dest >= items.length) return;
          moveTo(i, dest);
          // Keep focus on the handle that now holds the moved item.
          document.querySelector(`[data-reorder="${name}"][data-index="${dest}"]`)?.focus();
        },
      };
    },
  };
}

// Which items have their sub-items hidden, keyed by item text. Kept in localStorage so it survives reloads.
function loadCollapsed(name) {
  try {
    return JSON.parse(localStorage.getItem(`collapsed-${name}`)) ?? {};
  } catch {
    return {};
  }
}

// Used for todo and backlog. Each item has optional sub-items; top-level count is capped at MAX.
function ItemList({ name, items, onChange, checkbox = false, placeholder, onMove, canMove = true }) {
  const [draft, setDraft] = useState("");
  const [openSubs, setOpenSubs] = useState({}); // item index -> sub-item box open?
  const full = checkbox && items.length >= MAX; // only todo is capped
  const reorder = useReorder(name, items, onChange);
  const [collapsed, setCollapsed] = useState(() => loadCollapsed(name));

  useEffect(() => {
    localStorage.setItem(`collapsed-${name}`, JSON.stringify(collapsed));
  }, [name, collapsed]);

  function toggleCollapsed(text, value) {
    setCollapsed((c) => ({ ...c, [text]: value ?? !c[text] }));
  }

  function update(index, patch) {
    onChange(items.map((it, i) => (i === index ? { ...it, ...patch } : it)));
  }

  function add(e) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || full) return;
    onChange([...items, { text, subs: [], ...(checkbox ? { done: false } : {}) }]);
    setDraft("");
  }

  return (
    <>
      <ul className="items">
        {items.map((it, i) => (
          <li key={i} className={["", it.done ? "done" : "", reorder.dropClass(i)].filter(Boolean).join(" ")} {...reorder.rowProps(i)}>
            <div className="row">
              {checkbox && (
                <input
                  type="checkbox"
                  checked={!!it.done}
                  onChange={(e) => update(i, { done: e.target.checked })}
                  aria-label={`Mark "${plainText(it.text)}" done`}
                />
              )}
              <span className="grip" {...reorder.handleProps(i)}>⠿</span>
              {(it.subs ?? []).length > 0 && (
                <button
                  className="icon toggle"
                  aria-label={collapsed[it.text] ? "Show sub-items" : "Hide sub-items"}
                  aria-expanded={!collapsed[it.text]}
                  title={collapsed[it.text] ? "Show sub-items" : "Hide sub-items"}
                  onClick={() => toggleCollapsed(it.text)}
                >{collapsed[it.text] ? "▸" : "▾"}</button>
              )}
              <EditableText value={it.text} onSave={(text) => update(i, { text })} className="text" />
              {onMove && (
                <button
                  className="icon move"
                  aria-label={`Move "${plainText(it.text)}" to todo`}
                  title={canMove ? "Move to todo (with sub-items)" : `Todo is full (${MAX} items)`}
                  disabled={!canMove}
                  onClick={() => onMove(i)}
                >→ Todo</button>
              )}
              <button
                className="icon"
                aria-label="Add sub-item"
                title="Add sub-item"
                onClick={() => {
                  setOpenSubs((o) => ({ ...o, [i]: !o[i] }));
                  toggleCollapsed(it.text, false); // adding a sub-item needs the list open
                }}
              >+</button>
              <button className="icon" aria-label="Remove item" onClick={() => onChange(items.filter((_, j) => j !== i))}>×</button>
            </div>
            <SubList
              subs={it.subs ?? []}
              open={!!openSubs[i]}
              collapsed={!!collapsed[it.text]}
              onChange={(subs) => update(i, { subs })}
            />
          </li>
        ))}
      </ul>
      <form className="add" onSubmit={add}>
        <input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={full ? `Limit of ${MAX} reached` : placeholder}
          disabled={full}
          aria-label={placeholder}
        />
        <button type="submit" disabled={full || !draft.trim()}>Add</button>
      </form>
    </>
  );
}

// Renders nothing for an item with no sub-items. The add box appears only when `open`
// (toggled from the item's "+" button), so plain items look exactly like plain items.
function SubList({ subs, onChange, open, collapsed }) {
  const [draft, setDraft] = useState("");
  function add(e) {
    e.preventDefault();
    const text = draft.trim();
    if (!text) return;
    onChange([...subs, text]);
    setDraft("");
  }
  if (collapsed || (subs.length === 0 && !open)) return null;
  return (
    <div className="subs">
      {subs.map((s, i) => (
        <div key={i} className="sub">
          <EditableText value={s} onSave={(text) => onChange(subs.map((x, j) => (j === i ? text : x)))} />
          <button className="icon" aria-label="Remove sub-item" onClick={() => onChange(subs.filter((_, j) => j !== i))}>×</button>
        </div>
      ))}
      {open && <form className="add small" onSubmit={add}>
        <input value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Sub-item" aria-label="Sub-item" />
      </form>}
    </div>
  );
}

// Two columns: the item, and the item it is pending on.
function PendingTable({ items, onChange }) {
  const [item, setItem] = useState("");
  const [on, setOn] = useState("");
  const full = false; // pending is not capped
  const reorder = useReorder("pending", items, onChange);

  function setField(i, patch) {
    onChange(items.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  }

  function add(e) {
    e.preventDefault();
    if (!item.trim() || full) return;
    onChange([...items, { text: item.trim(), waitingOn: on.trim(), subs: [] }]);
    setItem("");
    setOn("");
  }

  return (
    <>
      <table className="pending">
        <thead>
          <tr><th>Item</th><th>Pending on</th><th aria-label="Actions" /></tr>
        </thead>
        <tbody>
          {items.map((it, i) => (
            <tr key={i} className={reorder.dropClass(i)} {...reorder.rowProps(i)}>
              <td>
                <span className="grip" {...reorder.handleProps(i)}>⠿</span>{" "}
                <EditableText value={it.text} transform={noPipes} onSave={(text) => setField(i, { text })} />
              </td>
              <td><EditableText value={it.waitingOn ?? ""} transform={noPipes} onSave={(waitingOn) => setField(i, { waitingOn })} /></td>
              <td>
                <button className="icon" aria-label="Remove pending item" onClick={() => onChange(items.filter((_, j) => j !== i))}>×</button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <form className="add stack" onSubmit={add}>
        <input value={item} onChange={(e) => setItem(e.target.value)} placeholder={full ? `Limit of ${MAX} reached` : "Item"} disabled={full} aria-label="Item" />
        <input value={on} onChange={(e) => setOn(e.target.value)} placeholder="Pending on" disabled={full} aria-label="Pending on" />
        <button type="submit" disabled={full || !item.trim()}>Add</button>
      </form>
    </>
  );
}
