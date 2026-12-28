import tailwindcss from '@tailwindcss/vite';
import { sveltekit } from '@sveltejs/kit/vite';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';
import { paraglideVitePlugin } from '@inlang/paraglide-js';
import type { Plugin } from 'vite';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';

function collabDevPlugin(): Plugin {
  return {
    name: 'collab-ws-dev',
    configureServer(server) {
      // Read .env file via Vite's loadEnv (process.env alone misses .env values)
      const env = loadEnv(server.config.mode, process.cwd(), '');
      const storageMode = env.PUBLIC_STORAGE_MODE || process.env.PUBLIC_STORAGE_MODE;

      if (storageMode !== 'server') return;

      const httpServer = server.httpServer;
      if (!httpServer) return;

      const initCollab = async () => {
        try {
          const Database = (await import('better-sqlite3')).default;
          const dbPath = env.DB_PATH || process.env.DB_PATH || 'data/erdmini.db';
          const db = new Database(dbPath, { readonly: false });
          db.pragma('journal_mode = WAL');
          db.pragma('foreign_keys = ON');

          // Use absolute path for dynamic import (Vite compiles config to temp dir)
          const collabServerPath = pathToFileURL(resolve('collab-server.js')).href;
          const { createCollabHandler } = await import(collabServerPath);
          const { handleUpgrade, notifySchemaChange, suspendDatabase, resumeDatabase } = createCollabHandler(db);
          globalThis.__erdmini_notifySchemaChange = notifySchemaChange;
          globalThis.__erdmini_collabDatabase = { suspendDatabase, resumeDatabase };

          // Take over upgrade handling to prevent conflict with Vite's HMR WebSocket.
          // Save Vite's existing upgrade listeners, remove them, then add a single
          // unified handler that dispatches /collab to our handler and everything
          // else to Vite's original handlers.
          const viteListeners = httpServer.listeners('upgrade').slice() as Function[];
          httpServer.removeAllListeners('upgrade');

          httpServer.on('upgrade', (request: import('http').IncomingMessage, socket: import('stream').Duplex, head: Buffer) => {
            if (!socket.listenerCount('error')) {
              socket.on('error', (err: Error) => {});
            }

            // Suppress expected connection reset errors
            const handled = handleUpgrade(request, socket, head);
            if (!handled) {
              // Not /collab — delegate to Vite's original handlers (HMR etc.)
              for (const listener of viteListeners) {
                listener.call(httpServer, request, socket, head);
              }
            }
          });

          console.log('[collab] WebSocket dev server initialized');
        } catch (e: unknown) {
          const msg = e instanceof Error ? e.message : String(e);
          console.warn('[collab] Dev WebSocket init failed:', msg);
        }
      };

      // Init after server starts listening (when Vite has registered its handlers)
      if (httpServer.listening) {
        initCollab();
      } else {
        httpServer.once('listening', initCollab);
      }
    },
  };
}

const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'));
const isServer = process.env.PUBLIC_STORAGE_MODE === 'server';
const basePath = (process.env.BASE_PATH || '') as '' | `/${string}`;

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    host: true,
    port: 3000,
    allowedHosts: [
      'localhost',
      '127.0.0.1',
      'home-macmini'
    ]
  },
  plugins: [
    tailwindcss(),
    sveltekit({
      adapter: isServer
        ? (await import('@sveltejs/adapter-node')).default()
        : (await import('@sveltejs/adapter-static')).default({ fallback: '404.html' }),
      // Absolute, so that resolve() also works for cookie paths and redirects on the server.
      paths: { base: basePath, relative: false },
      alias: { $lib: 'src/lib' },
    }),
    paraglideVitePlugin({
      project: './project.inlang',
      outdir: './src/lib/paraglide',
      strategy: ['localStorage', 'preferredLanguage', 'baseLocale'],
    }),
    collabDevPlugin(),
  ],
  optimizeDeps: {
    include: ['sql.js'],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes('node_modules')) return;
          if (id.includes('/xlsx/')) return 'vendor-xlsx';
          if (id.includes('@loancrate/prisma-schema-parser')) return 'vendor-prisma-parser';
          if (id.includes('/jspdf/') || id.includes('/svg2pdf.js/')) return 'vendor-pdf';
          if (id.includes('/html-to-image/')) return 'vendor-image-export';
          if (id.includes('/codemirror/') || id.includes('/@codemirror/')) return 'vendor-codemirror';
          if (id.includes('/d3-force/') || id.includes('/d3-')) return 'vendor-d3';
        },
      },
    },
  },
  test: {
    include: ['src/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/lib/**/*.{ts,svelte}'],
      exclude: ['src/lib/paraglide/**', '**/*.test.ts', '**/*.fixtures.ts', 'src/lib/utils/ddl-verify-sources.ts'],
      reporter: ['text-summary', 'json-summary', 'html'],
    },
  },
});
