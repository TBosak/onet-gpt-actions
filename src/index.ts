import { app } from "./app";
import { handleMcp } from "./mcp";
import type { Bindings } from "./types";

export default {
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "/mcp") return handleMcp(request, env, ctx);
    return app.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Bindings>;
