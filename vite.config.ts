import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import wasm from "vite-plugin-wasm";
import topLevelAwait from "vite-plugin-top-level-await";

import pkg from "./package.json" with { type: "json" };
import { checkBuiltPage, contentPolicyMetaTag } from "./src/security/content-policy.ts";

// M8: every built page carries the Content-Security-Policy as its first
// <head> element. Dev builds don't: the hot-reload preamble is inline.
// The finished page is checked too, so a build that would ship something
// the policy refuses fails here instead of loading blank on a phone.
const contentSecurityPolicy = () => ({
  name: "chama-content-security-policy",
  apply: "build" as const,
  transformIndexHtml: {
    order: "post" as const,
    handler(html: string, ctx: { filename: string }) {
      if (!/<head>/i.test(html)) throw new Error("content policy: page has no <head>");
      const out = html.replace(/<head>/i, (head) => `${head}${contentPolicyMetaTag()}`);
      checkBuiltPage(ctx.filename, out);
      return out;
    },
  },
});

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    // Sandbox build (poc.getchama.app): sim mode forced on. See src/sim/sandbox-build.ts.
    __CHAMA_SANDBOX__: process.env.VITE_CHAMA_SANDBOX === "1",
    // The marker string exists only in a sandbox bundle. As a plain constant,
    // vite 8 kept it in a shared chunk of every build, so the live lane could
    // no longer tell a live dist from a sandbox one.
    __CHAMA_SANDBOX_MARKER__: JSON.stringify(process.env.VITE_CHAMA_SANDBOX === "1" ? "chama-sandbox-build" : ""),
    // CHAMA_PROFILING=1 builds React's profiling bundle so the hidden ?perf=1
    // readout can name which part of the app re-rendered and for how long.
    // Release builds leave it off.
    __CHAMA_PROFILING__: process.env.CHAMA_PROFILING === "1",
    // Build stamp for local/test builds: lets the tester SEE that a Tauri /
    // Android-Studio refresh actually picked up the new bundle (the chip reads
    // "v2.0.3 · dev 14:32"). Release builds go through ship.sh, which exports
    // CHAMA_RELEASE=1 → the stamp is empty and users see the clean version.
    __BUILD_STAMP__: JSON.stringify(
      process.env.CHAMA_RELEASE === "1"
        ? ""
        : new Date().toISOString().slice(5, 16).replace("T", " "),
    ),
  },
  resolve: process.env.CHAMA_PROFILING === "1"
    ? { alias: [{ find: /^react-dom\/client$/, replacement: "react-dom/profiling" }] }
    : undefined,
  plugins: [
    react(),
    wasm(),
    topLevelAwait(),
    contentSecurityPolicy(),
  ],
  worker: {
    format: "es",
    plugins: () => [wasm(), topLevelAwait()],
  },
  optimizeDeps: {
    exclude: ["@fedimint/core", "@fedimint/transport-web"],
  },
  build: {
    target: "esnext",
    rollupOptions: { input: { main: "index.html", wake: "wake.html" } },
    // A sandbox build never lands in dist/, so nothing that packages dist/
    // (Android sync, Tauri, the live web lane) can pick it up by accident.
    outDir: process.env.VITE_CHAMA_SANDBOX === "1" ? "dist-sandbox" : "dist",
  },
  server: {
    port: 3000,
    // Bind the LAN too so a phone on the same network can open the dev
    // build (http://<mac-ip>:3000). Note: a bare-IP http origin is NOT a
    // secure context — camera QR scanning, notifications, and clipboard
    // write are degraded there; core trading crypto (noble, pure JS) works.
    host: true,
    // Cloudflared quick tunnels (`cloudflared tunnel --url http://localhost:3000`)
    // give the dev build a real https origin — the only way a phone gets a
    // SECURE context (OPFS wallet storage, camera QR, notifications) against
    // this server. Scoped to that domain; vite's default host check still
    // blocks everything else.
    allowedHosts: [".trycloudflare.com"],
  },
});
