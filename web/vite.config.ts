import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// Ports are shared with the Go server through the environment so the two
// cannot disagree; the root development script sets them.
const vitePort = Number(process.env.OMNIPLEX_VITE_PORT ?? 5199);
const serverPort = Number(process.env.OMNIPLEX_PORT ?? 8787);

/**
 * Runs every dynamic import through src/lib/fetchCode.ts instead of Vite's
 * preload helper, so one that fails on a bad link can be retried. The helper
 * is Vite's own virtual module, so a build in which it was never asked for
 * stops rather than shipping without retries.
 */
function retryableImports(): Plugin {
  let used = false;
  return {
    name: "retryable-imports",
    apply: "build",
    enforce: "pre",
    load(id) {
      if (id !== "\0vite/preload-helper.js") return;
      used = true;
      const helper = fileURLToPath(new URL("./src/lib/fetchCode.ts", import.meta.url));
      return { code: `export { fetchCode as __vitePreload } from ${JSON.stringify(helper)}`, moduleSideEffects: false };
    },
    generateBundle() {
      if (!used) this.error("Vite no longer loads dynamic imports through its preload helper; see retryableImports.");
    },
  };
}

// The Go server fronts the app in development as well as in production: it
// proxies anything that is not the API through to this dev server. So there is
// one URL and one origin either way, and this server only ever needs to be
// reachable from the Go process on loopback — never from the network.
export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
    retryableImports(),
    {
      name: "preserve-webdist-placeholder",
      closeBundle: () => writeFile(new URL("../cmd/omniplex/webdist/.gitkeep", import.meta.url), ""),
    },
  ],
  resolve: {
    // Mirrors the `~/*` path mapping in tsconfig.json; shadcn components
    // are generated with this alias, so the two must agree.
    alias: {
      "~": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  server: {
    port: vitePort,

    // The proxy target is a fixed port. Letting Vite drift to the next free
    // one when this is taken would leave the Go server proxying into nothing,
    // which is a confusing failure — better to say so at startup.
    strictPort: true,

    // Loopback only. The browser reaches Vite through the Go server, so
    // exposing this port to the network would add a second, unauthenticated
    // way in.
    host: "127.0.0.1",

    hmr: {
      // The page is served from the Go port, so the HMR socket has to go
      // there too and be proxied through. Pointing it at Vite's own port
      // would send the browser somewhere it cannot reach from a phone.
      clientPort: serverPort,
    },
  },
  build: {
    outDir: "../cmd/omniplex/webdist",
    emptyOutDir: true,
    modulePreload: {
      // index.html preloads nothing: the first load is one file.
      polyfill: false,
      // Vite lists what a module needs but not the module itself, which
      // fetchCode has to download too. The page's own list stays as it is.
      resolveDependencies: (file, deps, { hostType }) =>
        hostType === "js" ? [file, ...deps.filter((d) => d !== file)] : deps,
    },
  },
});
