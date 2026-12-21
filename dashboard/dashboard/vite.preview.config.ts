import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const dashboardRoot = fileURLToPath(new URL(".", import.meta.url));
const sharedRoot = fileURLToPath(new URL("../shared", import.meta.url));
const fixturesRoot = fileURLToPath(new URL("../fixtures", import.meta.url));

/**
 * Development sample preview only.
 * `npm run build` does not use this config, so fixture imports stay out of dist/.
 */
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "preview-html-for-routes",
      configureServer(server) {
        server.middlewares.use((req, _res, next) => {
          const path = req.url?.split("?")[0] ?? "";
          const asset = path.includes(".") || path.startsWith("/@") || path.startsWith("/node_modules");
          if (!asset) req.url = "/preview.html";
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
    host: "127.0.0.1",
    port: 43127,
    strictPort: true,
    fs: {
      allow: [dashboardRoot, sharedRoot, fixturesRoot],
    },
  },
  build: {
    outDir: "dist-preview",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: fileURLToPath(new URL("./preview.html", import.meta.url)),
    },
  },
});
