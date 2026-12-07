import { randomUUID } from "node:crypto";
import express, { type ErrorRequestHandler, type Express, type Request, type RequestHandler, type Response } from "express";
import cors from "cors";
import { ipKeyGenerator, rateLimit } from "express-rate-limit";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import type { Histogram } from "prom-client";
import { z } from "zod";
import { captureError } from "./errors.js";

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Locals {
      /** Set by bearerAuth on authenticated routes. */
      apiKeyId?: number;
      /** Set by bearerAuth on the ingest route, from the project's public ingest key. */
      projectId?: number;
    }
  }
}

export interface BaseAppOptions {
  logLevel: string;
  trustProxy: boolean;
  /** Browser origins allowed to call the API; empty means no cross-origin access. */
  corsOrigins: string[];
  httpDuration: Histogram<"method" | "route" | "status_code">;
  redact?: string[];
}

/** Express app with request ids, structured logs, security headers and per-route latency metrics. */
export function createBaseApp(o: BaseAppOptions): Express {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", o.trustProxy);
  app.use(
    pinoHttp({
      level: o.logLevel,
      redact: ["req.headers.authorization", "req.headers.cookie", 'req.headers["idempotency-key"]', ...(o.redact ?? [])],
      genReqId: (req, res) => {
        const given = req.headers["x-request-id"];
        const id = typeof given === "string" && /^[\w-]{1,64}$/.test(given) ? given : randomUUID();
        res.setHeader("x-request-id", id);
        return id;
      },
    }),
  );
  app.use(helmet());
  app.use(
    cors({
      origin: o.corsOrigins.length ? o.corsOrigins : false,
      methods: ["GET", "POST", "DELETE"],
      allowedHeaders: ["authorization", "content-type", "idempotency-key", "x-request-id"],
      maxAge: 600,
    }),
  );
  app.use((req, res, next) => {
    const end = o.httpDuration.startTimer();
    res.on("finish", () => {
      const route = (req.route as { path?: string } | undefined)?.path;
      end({ method: req.method, route: route ? `${req.baseUrl}${route}` : "unmatched", status_code: res.statusCode });
    });
    next();
  });
  return app;
}

/** Rate-limit key for the client IP; IPv6 is grouped by /56 so one host cannot rotate addresses. */
export const ipKey = (req: Request) => ipKeyGenerator(req.ip ?? "");

/** Fixed one-minute window; keyed by client IP unless a key function is given. */
export const perMinute = (limit: number, keyGenerator?: (req: Request, res: Response) => string) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: keyGenerator ?? ipKey,
    handler: (_req, res) => void res.status(429).json({ error: "Too many requests" }),
  });

/** Resolves `Authorization: Bearer <key>` to a key id in res.locals.apiKeyId, or answers 401. */
export function bearerAuth(
  findKeyId: (rawKey: string) => Promise<number | undefined>,
  local: "apiKeyId" | "projectId" = "apiKeyId",
): RequestHandler {
  return async (req, res, next) => {
    const match = /^Bearer (\S+)$/.exec(req.headers.authorization ?? "");
    const keyId = match ? await findKeyId(match[1]!) : undefined;
    if (keyId === undefined) return void res.status(401).json({ error: "Missing or invalid API key" });
    res.locals[local] = keyId;
    next();
  };
}

interface HttpError {
  status?: number;
  statusCode?: number;
  type?: string;
  expose?: boolean;
  message?: string;
}

const errorHandler: ErrorRequestHandler = (err: unknown, req, res, _next) => {
  if (err instanceof z.ZodError) return void res.status(400).json({ error: "Invalid request", issues: z.flattenError(err) });
  const e: HttpError = typeof err === "object" && err !== null ? err : {};
  const status = e.status ?? e.statusCode ?? 500;
  if (status >= 500) {
    req.log.error({ err }, "request failed");
    captureError(err);
  }
  const message =
    status >= 500
      ? "Internal Server Error"
      : e.type === "entity.parse.failed"
        ? "Invalid JSON body"
        : e.expose
          ? (e.message ?? "Bad request")
          : "Bad request";
  res.status(status).json({ error: message });
};

/** 404 for unmatched routes, then one error handler: validation errors are 400, 5xx details are hidden. */
export function finish(app: Express): Express {
  app.use((_req, res) => void res.status(404).json({ error: "Not found" }));
  app.use(errorHandler);
  return app;
}
