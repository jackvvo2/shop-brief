import type { Config, Context } from "@netlify/functions";
import { handleHistory } from "../../src/server/briefsHandler.ts";

export default async (req: Request, _context: Context) => handleHistory(req);

export const config: Config = { path: "/api/history", method: "GET" };
