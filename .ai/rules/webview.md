---
paths:
    - 'src/webview/**'
    - 'src/views/**'
    - 'src/connectionForm/**'
    - 'src/shared/**'
    - 'media/logos/**'
---

# Webviews — results grid and forms

The results grid is plain TypeScript + CSS (no framework). Moving to React/Svelte needs a trade-off discussion with the maintainer first, not a drive-by change.

## Security (`core.md` rule 3)

Query results are untrusted: a cell can contain `<script>` or anything else.

- CSP stays strict: `default-src 'none'; style-src ${cspSource}; script-src ${cspSource}`. Never add `'unsafe-inline'`, `'unsafe-eval'`, or remote origins.
- No inline `<script>`, `<style>`, `style="…"`, or `on…=` attributes. Styles go in `src/webview/*.css`; behavior in `src/webview/*.ts`.
- Insert data with `textContent` or `document.createElement` only. Never `innerHTML`, `outerHTML`, `insertAdjacentHTML`, or `document.write` with anything derived from data.
- `localResourceRoots` stays limited to `dist/webview` (forms add `media/logos`, nothing else).
- The table-edit save confirmation is rendered in the webview, so the strict CSP and `textContent`-only rules are what keep that confirmation trustworthy. Never relax them.
- The detail pane may indent JSON only by changing whitespace between tokens (`jsonText.ts`); never re-print values through `JSON.parse`. Copy always copies the value as stored (or as edited), never the indented form.
- Server messages (`StatementResult.messages`, SQL Server PRINT) are shown as text above the result.
- A MongoDB collection view sets `TableViewState.document`: the box is a Filter in mongosh syntax (parsed by the extension, `FilterHints.keywords` for its `$` operators) and Open Document asks for the selected row. Cells already hold mongosh notation; copy, CSV and JSON for documents are formatted in the extension from the documents it keeps (`CollectionSource`), never from the webview.
- A Redis key view sets `TableViewState.keyView`: one page in Redis's order (no filter, pager, sort or Count), `edit.key` (field / member) fixed on existing rows and typed in new ones, `locked` cells (shown as hex or shortened) never edited, `newCells` labels for untouched new cells, and no NULL. The extension builds the changes from its own copy of the key's bytes, never from the webview's text alone.
- Values cross the boundary as `Cell` (`string | null`) — already converted in the driver layer. The webview never changes how a value is displayed; client-side sorting may compare them as numbers, but always shows the original text.

## Build

- `src/webview/results.ts` (Results grid) and the forms `connectionForm.ts`, `dumpForm.ts`, `runScriptForm.ts`, `importForm.ts`, `tableDesignForm.ts`, `dangerForm.ts`, and the panels `explainView.ts`, `serverView.ts`, `diagram.ts`, and the forms `compareForm.ts` and `mockForm.ts` are esbuild entries (browser, IIFE) → `dist/webview/<name>.js` + `<name>.css` (imported from the TS file).
- They run in a browser: no Node built-ins, no `vscode` module, only `import type` from extension code (`types.ts`, `ResultsPanel.ts`, the form panels in `src/views/`, `connectionForm/fields.ts`, `transfer/dumpWriter.ts`). Forms don't import extension helpers at runtime, so a form may repeat a small check the extension also does (Import CSV's mapping warnings); the extension's check is the one that counts. Runtime imports come only from `src/webview/` and `src/shared/`.
- Other `src/webview/*.ts` modules (e.g. `autocomplete.ts`, `icons.ts`) and `src/shared/*.ts` are imported by an entry and bundled into it. Keep their logic DOM-free where possible so it can be tested in plain Node (`test/pure`).

## Forms (connection, dump, run file, CSV import)

- Every form is built from `src/webview/forms/kit.ts` (header, sections, fields, segmented controls, chips, switches, checklists, notes, action bar, status) and `src/webview/forms/form.css`, with `src/views/FormPanel.ts` on the extension side (`FormPanel`: the CSP below, roots, `retainContextWhenHidden`, `post`, `logo()`; `FormTabs`: one tab per key). New forms reuse them instead of adding their own styles or panel code, so all forms look and behave the same.
- The page posts `{ type: 'ready' }`; the panel replies with `init`. Everything a form sends is untrusted: the panel checks each field (enums, keys into its own lists, absolute paths) before acting.
- Tabs come from the kit's `tabs()` (counts, an "on" dot, an error dot, arrow keys over visible tabs); forms don't build their own tab strips.
- Anything a form could make the extension run or drop by name, such as SQL read from the database (SQLite triggers kept through a rebuild) or constraint names, is never taken from the form: the extension keeps it from what it read and merges it back (`withServerFields`).
- Forms for destructive actions (Truncate, Drop) use the danger badge and the red `.button.danger`, and enable it only when the object's name is typed exactly; the extension compares the name again.
- The ER diagram is SVG built with `createElementNS` and `textContent` (names in `<title>` for hover); positions are SVG `transform` attributes, never inline styles. Group and table header colors are only names from the theme palette (`GROUP_COLORS` → `--vscode-charts-*` through `c-<color>` classes), checked again by the extension. Export copies computed styles onto a detached clone through the CSSOM. PNG export draws that SVG from a `blob:` image: `img-src … blob:` is allowed on the diagram panel only (`FormPanel` option `blobImages`), and the extension checks the SVG start or PNG signature and size before writing the file.
- Panels that aren't forms (Explain, Server, ER Diagram) use the same kit, form.css and `FormPanel`, with a `ready` handshake and load tokens so an older answer never replaces a newer one. Sizes from data (the plan's cost bars) are CSS classes in steps, never inline styles (CSP). The Server panel's `init` carries `canTerminate`, `noun`, `cancelLabel`, `endLabel` and `slowLog` (the Slow Log tab) from `SERVER_TOOLS` (MongoDB: Kill Op, no End Session; Redis: Kill Client, no Cancel Query, Slow Log); the page never branches on database type.
- Compare Structure's form sends only picks (connection + schema from the lists the extension sent), ticks (item ids) and renames (column names). The extension recomputes the differences and SQL from its own snapshot for every change, keeps only valid renames (`validRenames`), and never takes SQL or designs from the form.
- Generate Mock Data's form sends only the row count, seed and per-column generator + options (generator ids from the extension's list, options as typed). The extension checks them (`checkMock`) and makes every value itself, the preview included; the form never sends row data.
- Long work (dump, run file, import) reports progress through the form's status, with Close turning into Cancel while it runs.
- A form's main button may be the confirmation for a write (Run N Statements) when the form first shows what will happen; the extension re-reads and re-checks its input when the button is clicked.

### Connection form

- Same CSP and `textContent`-only rules as the grid, plus `img-src ${cspSource}` for the database logos; `localResourceRoots` is `dist/webview` and `media/logos`, nothing wider.
- It never receives a stored password: password fields start empty ("Unchanged — type to replace"). Every field it sends is checked in the extension (`readValues`, `checkForm` in `src/connectionForm/fields.ts`), never only in the form.
- It gets the database kinds (labels, defaults, `USES_NETWORK`, `DATABASE_SCOPE`, logo URIs) from the registry in its `init` message, so it never branches on database type.
- Connection strings are parsed in the webview (`src/shared/connectionString.ts`, also used for `.env` URLs) only to fill fields; the box is cleared afterwards, since it may hold a password.
- It also gets each kind's `defaultSsl`, `instances`, `signIns`, `readOnlyNote`, `urlExample`, `sslModes`, `databaseLabel`, `sid`, `privileges` and `sshLocalPort` from the registry. **Trust Server Certificate** appears on a certificate failure with SSL `require`, only for kinds that offer no-verify (not Oracle: Thin mode always checks certificates), and only switches the SSL field to no-verify before trying again.
- Icons are DB Deck's own SVG paths (`icons.ts`, constants built with `createElementNS`). Database logos are files in `media/logos` (Simple Icons, CC0) and the Connections tree icons in `media/icons` (Tabler Icons, MIT, recolored per kind, through `treeIcons.ts`): the only fixed colors in the UI, with `-light` / `-dark` variants. SQL Server and Azure SQL use a neutral database icon (Tabler, MIT), not Microsoft's logos: Microsoft's brand guidelines don't allow its logos or product icons without a license (the product names are fine). Oracle likewise uses the Tabler icon in Oracle red: Oracle's logo guidelines require written authorization.

## Messaging

- Message shapes are the `ResultsMessage` union in `src/views/ResultsPanel.ts`. Add new messages there so both sides share the type.
- The webview posts `{ type: 'ready' }` when its script loads; the panel replies with the last message. This covers first load and reload after the panel was hidden — keep the handshake when changing either side.
- `ResultsPanel` tokens (`showLoading` → `showResults`) drop results from an older run. Keep that guarantee for anything asynchronous.
- Messages from the webview are the `ResultsRequest` union in the same file. They are untrusted: the service checks every field (offsets, column names) before using it. Paging uses `startRun()` instead of `showLoading()`, so the grid stays on screen while the webview shows its own busy state.
- One-off commands to the webview (`copyRequest`) are the `ResultsCommand` union: posted directly, never stored as the panel's `last` message, so they're not replayed on reload.
- A save is two steps: `save` (the extension validates and sends `confirmSave` with a one-time token) and `applySave` with that token. The extension runs only the change set it prepared under the token, once, and only if the same page is still shown. A collection view's `edit.documents` makes the grid delete-only (documents are edited in their own tab); `confirmSave.review` relabels Review (Commands). The panel shows an open confirmation again after the webview reloads (`shownConfirm`) and fires `onDidClose` when its tab is closed.
- Export and copy formatting happens in the extension (`src/export/formats.ts`). The webview sends which result, which rows (original indexes, in display order) and which columns (original indexes, in display order, leaving hidden ones out); the grid maps screen positions through `columns.ts`.
- `QueryController` acts only on the requests it owns and ignores the rest, so adding a request type can't reload the table page by accident.
- `cancel` cancels only the run on screen (the panel's current token); a run whose results were replaced is reached through DB Deck: Cancel Running Query.

## Look and feel

- Use VS Code theme CSS variables (`--vscode-foreground`, `--vscode-editor-background`, `--vscode-panel-border`, `--vscode-errorForeground`, …) — never hard-coded colors, so light, dark, and high-contrast themes all work.
- `NULL` is visibly different from the text `'NULL'` and from an empty string.
- Long values are truncated with an ellipsis and shown in full on hover.
