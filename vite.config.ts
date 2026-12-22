import { defineConfig, loadEnv, type Connect, type Plugin } from "vite";
import react from "@vitejs/plugin-react-swc";
import path from "path";
import { componentTagger } from "lovable-tagger";
import { dashcamPlayerPayload } from "./api/traqcare/player.js";
import { vehiclePlayerPayload } from "./api/traqcare/vehicle-player.js";
import { dashcamLivePayload } from "./api/traqcare/live.js";
import { dashcamPayload } from "./api/traqcare/dashcam.js";

function traqcareLivePlugin(env: Record<string, string>): Plugin {
  const handler: Connect.NextHandleFunction = async (req, res, next) => {
    const requestUrl = req.url ?? "";
    if (requestUrl.startsWith("/api/traqcare/")) res.setHeader("Cache-Control", "no-store");
    if (requestUrl.startsWith("/api/traqcare/dashcam")) {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const result = await dashcamPayload({
        method: req.method,
        query: Object.fromEntries(new URL(requestUrl, "http://localhost").searchParams),
        body: Buffer.concat(chunks).toString("utf8"),
        authorization: req.headers.authorization || "",
        apiKey: env.TRAQCARE_API_KEY,
        serviceKey: env.SUPABASE_SERVICE_ROLE_KEY,
      });
      res.statusCode = result.status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result.body));
      return;
    }

    if (requestUrl.startsWith("/api/traqcare/vehicle-player")) {
      if (req.method !== "GET") {
        res.statusCode = 405;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      const params = new URL(requestUrl, "http://localhost");
      const result = await vehiclePlayerPayload({
        authorization: req.headers.authorization || "",
        token: env.TRAQCARE_ACCESS_TOKEN,
        apiKey: env.TRAQCARE_API_KEY,
        base: env.TRAQCARE_BASE_URL || "https://a1.traqcare.com/v2.12",
        serviceKey: env.SUPABASE_SERVICE_ROLE_KEY,
        driverId: Number(params.searchParams.get("driverId")),
        schoolId: Number(params.searchParams.get("schoolId")),
        studentId: params.searchParams.get("studentId")
          ? Number(params.searchParams.get("studentId"))
          : null,
      });
      res.statusCode = result.status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result.body));
      return;
    }

    if (requestUrl.startsWith("/api/traqcare/player")) {
      if (req.method !== "GET") {
        res.statusCode = 405;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      const result = await dashcamPlayerPayload({
        authorization: req.headers.authorization || "",
        token: env.TRAQCARE_ACCESS_TOKEN,
        imei: env.TRAQCARE_IMEI || "124082278812",
        base: env.TRAQCARE_BASE_URL || "https://a1.traqcare.com/v2.12",
      });
      res.statusCode = result.status;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(result.body));
      return;
    }

    if (!requestUrl.startsWith("/api/traqcare/live")) {
      next();
      return;
    }
    if (req.method !== "GET") {
      res.statusCode = 405;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "Method not allowed" }));
      return;
    }

    const result = await dashcamLivePayload({
      key: env.TRAQCARE_API_KEY,
      imei: env.TRAQCARE_IMEI || "124082278812",
      base: env.TRAQCARE_BASE_URL || "https://a1.traqcare.com/v2.12",
    });
    res.statusCode = result.status;
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(result.body));
  };

  return {
    name: "traqcare-live-proxy",
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
  server: {
    host: "::",
    port: 8080,
  },
  plugins: [
    react(),
    traqcareLivePlugin(env),
    mode === 'development' &&
    componentTagger(),
  ].filter(Boolean),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
};
});
