import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

// Tauri expects a fixed dev port and a static build in ui/dist.
export default defineConfig({
  root: "ui",
  plugins: [react(), tailwindcss()],
  // Stock shadcn registry files import { cn } from "cn"; point it at our cn() (no extra package).
  resolve: {
    alias: [
      { find: /^cn$/, replacement: fileURLToPath(new URL("./ui/src/lib/utils.ts", import.meta.url)) },
      { find: "@", replacement: fileURLToPath(new URL("./ui/src", import.meta.url)) },
    ],
  },
  clearScreen: false,
  server: { port: 1420, strictPort: true, fs: { allow: [".."] } },
  base: "./",
  build: { outDir: "dist", emptyOutDir: true, target: "safari15" },
});
