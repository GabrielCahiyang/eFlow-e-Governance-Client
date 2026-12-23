import { handle } from "../_shared/lean.ts";
import { route } from "./handler.ts";

Deno.serve((request) => handle(request, "invitations-onboarding", route));
