import { createProjectSealsHandler } from "./handler.ts";
import { readSealEnv } from "./registry.ts";

Deno.serve(
  createProjectSealsHandler({
    url: Deno.env.get("SUPABASE_URL") ?? "",
    serviceKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    extraOrigins: Deno.env.get("EFLOW_ALLOWED_ORIGINS") ?? "",
    ipfsApi: Deno.env.get("PROJECT_SEAL_IPFS_API") ?? "",
    sealEnv: readSealEnv((key) => Deno.env.get(key)),
  }),
);
