import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The browser talks to /api on its own origin, as it does behind nginx in compose.
const API_URL = process.env.API_URL ?? "http://localhost:3100";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/api": { target: API_URL, rewrite: (path) => path.replace(/^\/api/, "") },
    },
  },
});
