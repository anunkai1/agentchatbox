import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { config } from "./config.js";

export const PROXY_TOKEN_HEADER = "x-acb-proxy-token";

/**
 * Security headers for every application response. Upload responses add a
 * stricter sandbox policy in uploads-serving.ts.
 */
export function securityHeaders(_req: Request, res: Response, next: NextFunction): void {
	res.setHeader(
		"Content-Security-Policy",
		[
			"default-src 'self'",
			"base-uri 'none'",
			"frame-ancestors 'none'",
			"form-action 'self'",
			"object-src 'none'",
			// Local Silero VAD needs WASM compilation, not JavaScript eval or a CDN.
			"script-src 'self' 'wasm-unsafe-eval'",
			"style-src 'self' 'unsafe-inline'",
			"img-src 'self' data: blob: https:",
			"media-src 'self' blob:",
			"connect-src 'self'",
			"font-src 'self'",
		].join("; "),
	);
	res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
	res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("X-Frame-Options", "DENY");
	res.setHeader("Permissions-Policy", "camera=(self), microphone=(self), geolocation=()");
	res.setHeader("Strict-Transport-Security", "max-age=31536000");
	next();
}

export function timingSafeEquals(given: string | undefined, expected: string): boolean {
	if (!given || !expected) return false;
	const a = Buffer.from(given);
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

function singleHeader(value: string | string[] | undefined): string | undefined {
	return typeof value === "string" ? value : undefined;
}

export function hasValidInternalBearer(authorization: string | undefined): boolean {
	if (!authorization?.startsWith("Bearer ")) return false;
	return timingSafeEquals(authorization.slice(7), config.internalToken);
}

export function hasValidProxyToken(token: string | undefined): boolean {
	if (!config.proxyToken) return false;
	return timingSafeEquals(token, config.proxyToken);
}

/**
 * Authenticates loopback HTTP/WebSocket traffic when proxy auth is enabled.
 * Accepts either the reverse proxy's shared token or this boot's internal
 * bearer (for same-user deployers/tooling). When proxyToken is unset (dev/test),
 * loopback access remains open.
 */
export function isAuthenticatedRequest(req: IncomingMessage): boolean {
	if (!config.proxyToken) return true;
	return (
		hasValidProxyToken(singleHeader(req.headers[PROXY_TOKEN_HEADER])) ||
		hasValidInternalBearer(singleHeader(req.headers.authorization))
	);
}

/**
 * Read-only loopback probes intentionally reachable without credentials:
 * - /api/health for host health checks and deployers
 * - /api/agent-status for the unprivileged Shed status observer
 */
export function isPublicLoopbackReadOnly(method: string | undefined, path: string): boolean {
	return (
		(method === "GET" || method === "HEAD") &&
		(path === "/api/health" || path === "/api/agent-status")
	);
}

/**
 * Express middleware closing the unauthenticated loopback trust gap.
 * /api/internal/* passes through to its own stricter internal-bearer gate
 * (which never accepts proxyToken, so browsers cannot reach /api/internal).
 */
export function requireLocalAccess(req: Request, res: Response, next: NextFunction): void {
	if (!config.proxyToken) {
		next();
		return;
	}
	if (isPublicLoopbackReadOnly(req.method, req.path)) {
		next();
		return;
	}
	const lowerPath = req.path.toLowerCase();
	if (lowerPath === "/api/internal" || lowerPath.startsWith("/api/internal/")) {
		next();
		return;
	}
	if (isAuthenticatedRequest(req)) {
		next();
		return;
	}
	if (lowerPath.startsWith("/api/")) {
		res.status(403).json({ error: "forbidden" });
		return;
	}
	res.status(403).type("text/plain").send("forbidden");
}

/** Exact Origin allowlist used for the WebSocket upgrade. */
export function isAllowedWsOrigin(origin: string | undefined): boolean {
	if (!origin) return config.allowMissingWsOrigin;
	return config.allowedOrigins.has(origin);
}
