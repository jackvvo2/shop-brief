import type { Config, Context } from "@netlify/functions";
import { handleStatus } from "../../src/server/briefsHandler.ts";

export default async (_req: Request, _context: Context) => handleStatus();

export const config: Config = { path: "/api/status", method: "GET" };
