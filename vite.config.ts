import { defineConfig } from "vite";
import { viteStaticCopy } from "vite-plugin-static-copy";

const host = process.env.TAURI_DEV_HOST;

// pdf.js needs its CMaps (non-Latin fonts in older PDFs), standard fonts,
// ICC color profiles and wasm decoders (JPEG2000/JBIG2) as plain files.
const pdfjsAssets = ["cmaps", "standard_fonts", "wasm", "iccs"].map((dir) => ({
  src: `node_modules/pdfjs-dist/${dir}/*`,
  dest: `pdfjs/${dir}`,
  rename: { stripBase: true },
}));

export default defineConfig({
  clearScreen: false,
  plugins: [viteStaticCopy({ targets: pdfjsAssets })],
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    watch: { ignored: ["**/src-tauri/**"] },
  },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
  build: {
    target: "es2022",
    sourcemap: !!process.env.TAURI_ENV_DEBUG,
  },
});
