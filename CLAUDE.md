# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

erdmini is a browser-based ERD (Entity Relationship Diagram) editor built with SvelteKit 3 + Svelte 5 Runes + Tailwind CSS v4. It runs in two modes controlled by `PUBLIC_STORAGE_MODE`:

- **Local mode** (default): Pure SPA with IndexedDB storage, no auth, no server
- **Server mode**: Node.js + SQLite, authentication (local + OIDC), WebSocket collaboration, MCP integration

## Commands

```bash
# Development
pnpm dev              # Local mode dev server (port 3000)
pnpm dev:server       # Server mode dev server (with auth + collab + SQLite)

# Build
pnpm build            # Static SPA build (adapter-static → build/)
pnpm build:server     # Server mode build (adapter-node → build/)
pnpm start:server     # Run production server (after build:server)

# Type checking (no linter/formatter configured — svelte-check is the only code quality tool)
pnpm check            # svelte-check with strict TypeScript

# Testing (vitest, configured in vite.config.ts)
pnpm test             # Run all tests once
pnpm test:watch       # Watch mode
npx vitest run src/lib/utils/ddl-export.test.ts          # Single test file
npx vitest run -t "test name pattern"                     # Single test by name

# Real-database verification (Docker: PostgreSQL, MySQL, MariaDB, SQL Server, Oracle XE; local sqlite3 + H2 jar)
scripts/verify-ddl.sh [--keep] [export|roundtrip|orm|migration]   # default: all; also Actions > "Verify DDL on real databases"
```

## Architecture

### Dual-Mode Build

`vite.config.ts` dynamically selects the adapter based on `PUBLIC_STORAGE_MODE`:
- `server` → `@sveltejs/adapter-node`
- otherwise → `@sveltejs/adapter-static` with SPA fallback

### State Management

All stores use **Svelte 5 Runes** (`.svelte.ts` files with `$state`). They are singleton class instances — no legacy Svelte stores API.

- **`erd.svelte.ts`**: Central store. Two exports: `erdStore` (schema, selection, undo/redo stack, all CRUD methods) and `canvasState` (viewport transform, grid snap, display mode, active schema). Every mutation calls `_emitOp()` to publish a `CollabOperation`.
- **`project.svelte.ts`**: Multi-project management. Delegates to the injected `StorageProvider`. New projects save the index before the schema (the server grants ownership from the index). `loadError` (storage unreadable) and `previewing` (share link on screen) block all saving. A schema is written only when it changed since it was opened or last saved, so opening a project never overwrites MCP or peer changes. A save names the schema revision it is based on; when MCP changed the schema since, the server answers 409 and the store merges both sides (`mergeSchemas()` in `src/lib/utils/schema-merge.ts`) and saves again. The same merge applies MCP and reconnect messages without dropping unsaved edits (`receiveSchema()`). The autosave waits 300ms; `useAutoSave` stores pending edits at once when the page is hidden, closed or left (`saveOnExit()`: `keepalive` up to 60 KB in server mode; larger projects get the browser's leave prompt).
- **`collab.svelte.ts`**: WebSocket connection state, peers, remote cursors/selections.
- **`memo-drag.svelte.ts`**: Memo drag hover state for memo-table attachment.
- **`auth.svelte.ts`**, **`permission.svelte.ts`**, **`theme.svelte.ts`**, **`language.svelte.ts`**, **`dialog.svelte.ts`**, **`fk-drag.svelte.ts`**

### Storage Layer (`src/lib/storage/`)

`StorageProvider` interface with two implementations:
- `LocalStorageProvider` — IndexedDB (`erdmini` database)
- `ServerStorageProvider` — REST calls to `/api/storage/*`. `X-Schema-Revision` carries `schemas.revision` (V019), which only changes made outside the editor raise: MCP writes and saves without the header. Editors of one room exchange operations, so their saves do not conflict

Factory in `index.ts` selects based on `PUBLIC_STORAGE_MODE`.

### Server-Side (`src/lib/server/`)

Only loaded in server mode. Includes:
- **`db.ts`**: Singleton SQLite (better-sqlite3, WAL mode). Calls `runMigrations()` on first access.
- **`migrate.ts`**: Flyway-style migration runner. Auto-discovers `migrations/*.sql` via `import.meta.glob`, tracks versions in `schema_migrations` table with SHA-256 checksums, supports baseline detection for existing DBs.
- **`migrations/`**: Versioned SQL files (`V001__initial_schema.sql`, etc.). Add new `V###__description.sql` files for schema changes — never modify applied migrations.
- **`auth/`**: Password hashing (argon2), sessions (30-day, cookie-based), API keys (`erd_` prefix + SHA-256), OIDC (PKCE flow via openid-client), permission hierarchy (viewer < editor < owner, admin bypasses).
- **`mcp/`**: Stateless MCP server at `/mcp` route. Fresh `McpServer` per POST request. `Authorization: Bearer` token auth with scoped API key permissions. 89 tools: CRUD for tables/columns/FKs/memos/domains, FK update, unique key/index CRUD, column reorder, table duplicate, memo attach/detach, auto-layout, group/schema rename, schema read/export/lint/diagram/DDL, domain analysis/coverage/dictionary, schema namespace CRUD, snapshots, bulk ops (delete_tables, bulk_add_tables, bulk_add_columns, bulk_update_table_schema, bulk_update_tables, bulk_update_columns, bulk_assign_domain), search (get_project_by_name, get_table_by_name, search_columns, find_orphan_tables), table templates (list_table_templates, create_table_from_template), snapshot diff/migration SQL. Write ops call `notifyCollabSchemaChange()`.
- **`embed.ts`**: Embed token CRUD — `generateEmbedToken()` (32-byte hex), `createEmbedToken()`, `validateEmbedToken()`, `verifyEmbedPassword()` (argon2), `listEmbedTokens()`, `deleteEmbedToken()`, `deleteProjectEmbedTokens()`. Migration V009 creates `embed_tokens` table.
- **`project-data.ts`**: `deleteProjectData()` (every per-project table; API key scopes are kept on purpose, since a key without scopes is unrestricted) and `transferUserProjects()` (user deletion). Use these instead of ad-hoc deletes.
- **`logger.ts`**: Structured logger — `LOG_FORMAT=json` outputs JSON Lines to stdout, `LOG_FORMAT=text` (default) outputs `[module] message`. `LOG_LEVEL` filters (debug/info/warn/error). Uses `process.env` (not `$env`) for compatibility with plain JS files. Companion `logger.js` at project root for `server.js`/`collab-server.js`.

### Real-time Collaboration

- **`collab-server.js`** (plain JS, not TypeScript): WebSocket room manager. Runs in Vite dev plugin and production `server.js`. Handles join/leave/operation/presence/sync messages with session auth, permission checks, and Origin header validation (CSRF defense-in-depth).
- **`src/lib/collab/collab-client.ts`**: Browser WebSocket client with auto-reconnect (exponential backoff).
- **`src/lib/collab/operation-bridge.ts`**: Translates `CollabOperation` ↔ `erdStore` mutations. Sets `_isRemoteOp` flag to suppress undo history for remote changes.
- **`globalThis.__erdmini_notifySchemaChange`**: Bridges TypeScript server code → JS collab server without circular imports.

### Canvas Rendering

Tables and memos are DOM `div` elements with CSS `transform` (not Canvas/WebGL). FK lines are SVG overlaid on the canvas. Memos are sticky note cards (`MemoCard.svelte`) with drag, resize, inline editing, color selection, and table attachment (drag onto table to attach, moves with table). Schema namespaces filter visible tables/memos/FK lines via `SchemaTabBar.svelte`. This makes drag/selection/editing straightforward.

### Component Modularization

Large components are split into focused sub-components:
- **`Toolbar.svelte`** → 7 dropdown components in `src/lib/components/toolbar/` (ProjectDropdown, ImportDropdown, ExportDropdown, ToolsDropdown, SettingsDropdown, ShortcutsDropdown, UserMenu)
- **`Sidebar.svelte`** → `SidebarTableRow.svelte`, `SidebarGroupHeader.svelte`, `src/lib/utils/sidebar-rows.ts` (pure `buildVirtualRows()`)
- **`DomainModal.svelte`** → `DomainCoverageDashboard.svelte`, `DomainEditForm.svelte`
- **`admin/+page.svelte`** → 6 tab components in `src/routes/admin/_components/` (Users, OIDC, ApiKeys, Projects, Backup, Audit)
- **`UniqueKeyModal` + `IndexModal`** → unified `ConstraintModal.svelte` (mode prop)
- **Shared utilities**: `ColorDotPicker.svelte`, `ChangePasswordModal.svelte`, `src/lib/utils/image-export.ts`, `src/lib/server/auth/guards.ts` (`requireAdmin()`), `src/lib/utils/history-labels.ts` (`resolveHistoryLabel()`)
- **CSS scoping pattern**: Parent uses `.parent-class :global(.child-class)` to cascade styles to child components

### i18n

Paraglide JS v2 with four languages: Korean (base locale), English, Japanese, Chinese. Message files in `messages/`. Auto-generated code in `src/lib/paraglide/` (excluded from TypeScript). Locale strategy: `localStorage` → browser preference → Korean fallback.

## Key Patterns

- **`PUBLIC_STORAGE_MODE` env var** gates everything: adapter selection, storage provider, auth middleware, collab features
- **`hooks.server.ts`** dynamically imports server modules to avoid loading them in static builds
- **Imports from `src/lib`** use `#lib/…` with the file extension (`package.json` `imports`), e.g. `#lib/utils/paths.ts`, `#lib/store/erd.svelte.ts`; `$lib` is deprecated in SvelteKit 3
- **App env vars are declared in `src/env.ts`** and imported by name from `$app/env/public` / `$app/env/private`; add new ones there
- **Base path**: use `appPath()` / `cookiePath()` / `routePath()` from `src/lib/utils/paths.ts`. `paths.relative` is off because `resolve()` otherwise returns relative paths on the server, which breaks cookies and redirects
- All utility functions in `src/lib/utils/` are pure; most have corresponding `.test.ts` files (135 test files, ~4000 tests; `*.verify.test.ts` only produce files for `scripts/verify-ddl.sh`)
- 49 collab operation types in `src/lib/types/collab.ts` covering all schema mutations (tables, columns, FKs, domains, memos, schemas)
- `_isRemoteOp` and `_isUndoRedoing` flags on `erdStore` prevent unwanted undo history entries
- The main page (`src/routes/+page.svelte`) orchestrates all top-level effects: collab lifecycle, undo snapshots, debounced auto-save, keyboard shortcuts
- **Layout constants** in `src/lib/constants/layout.ts`: `TABLE_W=220`, `HEADER_H=37`, `ROW_H=26` — used for FK line routing, auto-layout, and SVG export
- **Column/FK extras**: `ForeignKey.name` (constraint name; unnamed → `fk_<table>_<columns>`), `Column.unsigned` / `ColumnDomain.unsigned` (MySQL/MariaDB only, `UNSIGNED_TYPES`; other dialects write signed with a `-- NOTE`). Exports to Prisma (provider per dialect), Drizzle and DBML carry both
- **SQL text helpers** in `src/lib/utils/sql-text.ts` (`stripSqlComments`, `splitSqlStatements`): split/strip outside strings and quoted names — never `sql.split(';')`
- **ID generation** uses 8-char alphanumeric via `crypto.getRandomValues()` (`generateId()` in `common.ts`), not UUIDs
- **Tailwind CSS v4** — config via CSS (no `tailwind.config.js`)
- **`xlsx` (SheetJS)** installs from `vendor/`, not npm, where the last version has known vulnerabilities. Update steps: `vendor/README.md`
- **DB access** uses raw `db.prepare()` (better-sqlite3) directly in route handlers — no ORM or repository layer by design. Domain-specific helpers exist where needed (`session.ts`, `api-key.ts`, `embed.ts`, `db-helpers.ts`), but a global abstraction layer is intentionally avoided to keep the "mini" philosophy
- **Migration system** is checksum-verified on startup — never modify applied SQL migration files, only add new `V###__description.sql` files
- **App version** injected at build time via `__APP_VERSION__` (from `package.json`). Displayed in shortcuts panel (`?` button) and embed header
- **TODO list** in `docs/TODO.md` — feature improvement backlog; check remaining items when asked about pending work

## Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PUBLIC_STORAGE_MODE` | `local` | `local` or `server` |
| `DB_PATH` | `data/erdmini.db` | SQLite file path (server mode) |
| `PORT` | `3000` | HTTP port (server mode) |
| `ADMIN_USERNAME` | `admin` | Initial admin username |
| `ADMIN_PASSWORD` | auto-generated | Initial admin password |
| `BASE_PATH` | — | Subdirectory deployment path |
| `PUBLIC_SITE_URL` | — | Canonical URL for SEO |
| `PUBLIC_APP_URL` | `http://localhost:3000` | App URL for OIDC redirect URIs |
| `SESSION_MAX_AGE_DAYS` | `30` | Session cookie expiry in days |
| `BODY_SIZE_LIMIT` | `50M` | Largest accepted request body; also caps schema saves and database restore uploads (server mode) |
| `ORIGIN` | — | Public URL of the server, e.g. `http://erd.local:3000`. Required when served over plain HTTP or behind a proxy that does not forward the host and protocol |
| `ADDRESS_HEADER` | — | Header holding the client IP behind a proxy, e.g. `X-Forwarded-For`. Without it every user shares one login rate limit |
| `AUDIT_RETENTION_DAYS` | `720` | Audit log retention period in days |
| `AUDIT_CLEANUP_HOUR` | `3` | Hour (0-23) for daily audit log cleanup |
| `LOG_FORMAT` | `text` | `json` (structured JSON Lines) or `text` (bracket prefix) |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` |

## Security

### XSS Protection
- Svelte default text rendering — all user input (table/column names, memos, comments) auto-escaped
- `{@html}` used only in `+layout.svelte` for JSON-LD structured data, with `</` escape (`safeJsonLd()`)
- No `innerHTML`, `eval()`, `document.write()` usage in codebase
- Response headers: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY` (except `/embed`), `Referrer-Policy: strict-origin-when-cross-origin`, `Content-Security-Policy` (script/style `'self' 'unsafe-inline'`, embed routes get `frame-ancestors *`)

### CSRF Protection
- All state-changing APIs use JSON bodies — SvelteKit origin validation covers these automatically
- Requests without a `Content-Type` (DELETE, logout) are rejected by SvelteKit unless their Origin equals the server URL; `request-origin.js` (used by `server.js`) lets through the ones that are not cross-site, so `http://localhost` works without `ORIGIN`
- Session cookie: `httpOnly`, `sameSite: strict` (`lax` for OIDC logins), `secure` (HTTPS)
- WebSocket upgrade: Origin header validation + session authentication
- MCP endpoint: Bearer token auth (not cookie-based, immune to CSRF)
- No `Access-Control-Allow-Origin` headers set (same-origin only)

### Local Mode Security
- Schema data stored in IndexedDB (browser same-origin policy)
- localStorage stores UI preferences only (theme, grid, line type) — no schema data
- Server mode: schema stored in SQLite only, no browser persistence of schema data

## Code Quality

- When fixing bugs or adding features, systematically check ALL related edge cases before reporting completion. For UI changes, check: shared/readonly modes, disabled states, toolbar visibility, copy/export buttons, and permission variations (owner/editor/viewer/anonymous, canCreateProject/canCreateApiKey/canCreateEmbed).
- When making UI changes, never remove existing functionality without explicit approval. Before completing a UI task, verify all pre-existing buttons/controls are still present.
- When debugging UI issues, check CSS/layout problems early before diving into deep backend investigation.
