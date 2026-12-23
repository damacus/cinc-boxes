import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  build: {
    outDir: "dist/client",
  },
  optimizeDeps: {
    include: ["react", "react-dom/client"],
  },
  server: {
    host: "0.0.0.0",
    allowedHosts: ["terminal.local"],
    proxy: Object.fromEntries(
      ["/auth", "/api", "/feeds", "/metadata", "/artifacts"].map(path => [path, process.env.BOX_API_TARGET || "http://127.0.0.1:4174"]),
    ),
    warmup: {
      clientFiles: ["./src/main.tsx"],
    },
  },
  plugins: [react()],
});
