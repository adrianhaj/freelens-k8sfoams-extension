import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/** The demo website, see demo/main.tsx. The extension itself is built by vite.config.mjs. */
export default defineConfig({
  root: "demo",
  // Relative, because GitHub Pages serves it below the name of the repository.
  base: "./",
  assetsInclude: ["**/*.gz"],
  plugins: [react()],
  build: { target: "esnext", outDir: "../dist-demo", emptyOutDir: true, license: { fileName: "licenses.md" } },
});
