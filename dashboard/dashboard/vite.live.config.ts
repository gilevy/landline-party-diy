import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const dashboardRoot = fileURLToPath(new URL(".", import.meta.url));
const sharedRoot = fileURLToPath(new URL("../shared", import.meta.url));

/** Local `wrangler dev` in ../../worker (`npm run dev` there). Loopback only. */
const WORKER = "http://127.0.0.1:8787";
/** What a personal agent calls on the Worker, so signing one in can be tried locally. */
const AGENT_PATHS = ["/mcp", "/oauth/", "/.well-known/"];

/**
 * Local Worker entry, development only. Serves `live.html` on http://localhost:43130 and proxies `/v0` to the Worker
 * on this machine, so the browser sees one origin and the Worker's `__Host-` session cookie applies.
 * `npm run build` does not use this config: the production entry stays the unconfigured, fail-closed one.
 * Open it as `localhost`, not `127.0.0.1`: the Worker only accepts mutations whose Origin is its OPERATOR_ORIGIN.
 */
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "live-html-for-routes",
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          const path = req.url?.split("?")[0] ?? "";
          const passthrough =
            AGENT_PATHS.some((prefix) => path.startsWith(prefix)) || path.startsWith("/v0/") || path.includes(".") || path.startsWith("/@") || path.startsWith("/node_modules");
          if (!passthrough) req.url = "/live.html";
          next();
        });
      },
    },
  ],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    host: "localhost",
    port: 43130,
    strictPort: true,
    proxy: {
      // WebSocket routes must precede the general HTTP proxy.
      "/v0/companions/socket": { target: WORKER, changeOrigin: false, ws: true },
      "/v0/test-call": { target: WORKER, changeOrigin: false, ws: true },
      ...Object.fromEntries(AGENT_PATHS.map((prefix) => [prefix, { target: WORKER, changeOrigin: false }])),
      "/v0": { target: WORKER, changeOrigin: false, ws: false },
    },
    fs: {
      allow: [dashboardRoot, sharedRoot],
    },
  },
  build: {
    outDir: "dist-live",
    emptyOutDir: true,
    // The test call's microphone worklet must be its own file: the page's script-src is 'self', which refuses a
    // worklet inlined as a data: URL. Everything else keeps Vite's default.
    assetsInlineLimit: (file) => (file.endsWith("test-call-worklet.js") ? false : undefined),
    sourcemap: false,
    rollupOptions: {
      input: fileURLToPath(new URL("./live.html", import.meta.url)),
    },
  },
});
