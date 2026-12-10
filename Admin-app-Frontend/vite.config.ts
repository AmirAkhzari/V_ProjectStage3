/// <reference types="vitest/config" />
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";
import { assertProductionMockOff } from "./src/catalogOffer/mockGate.ts";

// Vite config — https://vitejs.dev/config/
export default defineConfig({
  plugins: [react(), adminMockGate(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: parseInt(process.env.PORT || "8444"),
    strictPort: true,
    // Dev only: the browser calls same-origin `/v1`; the dev server forwards it to the backend.
    proxy: {
      "/v1": {
        target: process.env.VITE_DEV_API_TARGET ?? "http://localhost:8787",
        changeOrigin: true,
      },
    },
  },
  preview: {
    port: parseInt(process.env.PORT || "8444"),
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: "./src/test/setup.ts",
    env: { VITE_API_MODE: "mock" },
  },
});

function adminMockGate(): Plugin {
  return {
    name: "admin-media-mock-gate",
    configResolved(config) {
      assertProductionMockOff(
        config.command,
        config.mode,
        config.env.VITE_ADMIN_MEDIA_MOCK ?? process.env.VITE_ADMIN_MEDIA_MOCK,
        config.command === "build" && !config.isProduction,
      );
    },
  };
}
