import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: "/static/",
  plugins: [react()],
  build: { outDir: "dist-react", emptyOutDir: true } /* NOT app/static: that folder holds the live vanilla-JS interface and emptyOutDir would delete it */,
  server: { proxy: { "/api": "http://127.0.0.1:8000" } }
});
