import type { Config, Context } from "@netlify/functions";
import { handleBriefs } from "../../src/server/briefsHandler.ts";

export default async (req: Request, context: Context) => handleBriefs(req, context.ip ?? "unknown");

export const config: Config = { path: "/api/briefs", method: ["GET", "POST"] };
