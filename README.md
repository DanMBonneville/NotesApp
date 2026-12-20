# Notes app

A small local app with three lists: **Todo**, **Backlog** and **Pending**. It runs in your browser, reads and writes plain Markdown files, and can ask Claude about your lists or change them for you.

## Requirements

- Node.js (a recent LTS version)
- The Claude Code CLI installed at `~/.local/bin/claude`, for the "Ask Claude" box

## Setup

```sh
npm install
npm run dev
```

Then open http://127.0.0.1:5183.

`npm run dev` starts two processes:

- the web app on port **5183**
- the local API server on port **5174**, bound to `127.0.0.1` only

## Where the lists are stored

The lists are three Markdown files in a folder, `~/notes` by default:

| File | Contents |
| --- | --- |
| `todo.md` | Up to 3 items |
| `backlog.md` | Any number of items |
| `pending.md` | Items and what each one is waiting on |

To use a different folder, set `NOTES_DIR` before starting the server:

```sh
NOTES_DIR=/path/to/folder npm run dev
```

The files are created when you first save. You can also edit them by hand in any text editor. The app re-reads them on every request.

### File format

```markdown
<!-- todo.md -->
- [ ] Call the bank
- [x] Pay rent
  - sub-item under the item above

<!-- backlog.md -->
- Learn to sail
- [Target registry](https://www.target.com/)

<!-- pending.md -->
- Order the desk | pending on: delivery
```

- Todo items start with `- [ ]` (open) or `- [x]` (done).
- Sub-items are indented two or more spaces under their item.
- Pending items use `| pending on: ...` for what they are waiting on. Avoid `|` inside the item text.
- Links use standard Markdown: `[label](https://example.com)`. A bare `https://` URL also becomes a link.

## Using the app

- **Add**: type in the box at the bottom of each column and press Add. Use the **+** button on an item to add sub-items.
- **Edit**: double-click an item or sub-item to edit it. Press Enter or click away to save, or Escape to cancel. Empty text is never saved.
- **Reorder**: drag the **⠿** handle onto another row. With the keyboard, focus the handle and press ↑ or ↓.
- **Collapse**: items with sub-items have a **▸ / ▾** toggle. Which items are collapsed is remembered in the browser.
- **Move to todo**: each backlog item has a **→ Todo** button that moves it, with its sub-items, to the todo list. It is disabled when the todo list has 3 items.
- **Remove done todos**: removes checked todo items. It is enabled only after you have changed all three lists since the last time you used it.
- **Ask Claude**: ask a question about your lists, or ask for a change, such as "move 'call the bank' from backlog to todo". Claude's proposed changes are checked by the server and applied all at once, or not at all. Claude itself cannot write to the files.

## Project layout

```
server/index.js   Express API: reads and writes the lists, runs the Claude prompt
src/App.jsx       React UI
src/styles.css    Styles
vite.config.js    Dev server, proxies /api to the API server
```
