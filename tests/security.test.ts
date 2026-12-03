import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { mountChatWs, shutdownChatWs } from "../src/server/chat.js";
import { config } from "../src/server/config.js";
import { createInternalSessionsRouter } from "../src/server/internal-sessions.js";
import {
	isAllowedWsOrigin,
	PROXY_TOKEN_HEADER,
	requireLocalAccess,
	securityHeaders,
} from "../src/server/security.js";
import { createUploadsServingRouter, safeInlineMime } from "../src/server/uploads-serving.js";

const originalUploadsDir = config.uploadsDir;
const originalProxyToken = config.proxyToken;
let server: Server | null = null;
const tempDirs: string[] = [];

afterEach(async () => {
	config.uploadsDir = originalUploadsDir;
	config.proxyToken = originalProxyToken;
	shutdownChatWs();
	if (server) {
		await new Promise<void>((resolve) => server!.close(() => resolve()));
		server = null;
	}
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("HTTP and upload security", () => {
	it("sets browser hardening headers without CORS", async () => {
		const app = express();
		app.disable("x-powered-by");
		app.use(securityHeaders);
		app.get("/", (_req, res) => res.json({ ok: true }));
		server = createServer(app);
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing test address");
		const response = await fetch(`http://127.0.0.1:${address.port}/`);
		expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(response.headers.get("content-security-policy")).toContain("'wasm-unsafe-eval'");
		expect(response.headers.get("content-security-policy")).not.toContain("'unsafe-eval'");
		expect(response.headers.get("x-content-type-options")).toBe("nosniff");
		expect(response.headers.get("x-powered-by")).toBeNull();
		expect(response.headers.get("access-control-allow-origin")).toBeNull();
	});

	it("uses an exact WebSocket Origin allowlist", () => {
		const allowed = [...config.allowedOrigins][0];
		expect(allowed).toBeTruthy();
		expect(isAllowedWsOrigin(allowed)).toBe(true);
		expect(isAllowedWsOrigin("https://example.com")).toBe(false);
	});

	it("blocks unauthenticated loopback HTTP and WebSocket requests when proxyToken is set", async () => {
		const testToken = "a".repeat(64);
		config.proxyToken = testToken;

		const app = express();
		app.use(requireLocalAccess);
		app.use("/api/internal", createInternalSessionsRouter());
		app.get("/api/health", (_req, res) => res.json({ status: "ok" }));
		app.post("/api/health", (_req, res) => res.json({ status: "should-not-run" }));
		app.get("/api/agent-status", (_req, res) => res.json({ sessions: [] }));
		app.get("/api/file", (_req, res) => res.json({ secret: "nope" }));
		app.get("/api/projects", (_req, res) => res.json({ projects: [] }));
		app.get("/", (_req, res) => res.send("index"));

		server = createServer(app);
		mountChatWs(server);
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing test address");
		const base = `http://127.0.0.1:${address.port}`;

		// Read-only health and status stay reachable without credentials.
		expect((await fetch(`${base}/api/health`)).status).toBe(200);
		expect((await fetch(`${base}/api/health`, { method: "HEAD" })).status).toBe(200);
		expect((await fetch(`${base}/api/agent-status`)).status).toBe(200);

		// Sensitive and non-GET loopback requests fail closed without credentials.
		expect((await fetch(`${base}/api/health`, { method: "POST" })).status).toBe(403);
		expect((await fetch(`${base}/api/file`)).status).toBe(403);
		expect((await fetch(`${base}/api/projects`)).status).toBe(403);
		expect((await fetch(`${base}/`)).status).toBe(403);
		expect(
			(await fetch(`${base}/api/file`, { headers: { [PROXY_TOKEN_HEADER]: "wrong" } })).status,
		).toBe(403);

		// Proxy token unlocks browser routes, but never /api/internal/*.
		expect(
			(await fetch(`${base}/api/file`, { headers: { [PROXY_TOKEN_HEADER]: testToken } })).status,
		).toBe(200);
		expect(
			(await fetch(`${base}/`, { headers: { [PROXY_TOKEN_HEADER]: testToken } })).status,
		).toBe(200);
		expect(
			(
				await fetch(`${base}/api/internal/sessions`, {
					headers: { [PROXY_TOKEN_HEADER]: testToken },
				})
			).status,
		).toBe(404);

		// Internal per-boot bearer unlocks same-user tooling and /api/internal/*.
		const internalAuth = { authorization: `Bearer ${config.internalToken}` };
		expect((await fetch(`${base}/api/projects`, { headers: internalAuth })).status).toBe(200);
		expect((await fetch(`${base}/api/internal/sessions`, { headers: internalAuth })).status).toBe(
			200,
		);

		// WebSocket upgrade with forged allowed Origin but no proxy token is rejected with 403.
		const allowedOrigin = [...config.allowedOrigins][0];
		const rejectedStatus = await new Promise<number>((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/chat`, {
				headers: { origin: allowedOrigin },
			});
			ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
			ws.once("open", () => {
				ws.close();
				reject(new Error("unauthenticated WebSocket upgrade unexpectedly succeeded"));
			});
		});
		expect(rejectedStatus).toBe(403);

		// WebSocket upgrade with both allowed Origin and valid proxy token succeeds.
		await new Promise<void>((resolve, reject) => {
			const ws = new WebSocket(`ws://127.0.0.1:${address.port}/api/chat`, {
				headers: { origin: allowedOrigin, [PROXY_TOKEN_HEADER]: testToken },
			});
			ws.once("open", () => {
				ws.close();
				resolve();
			});
			ws.once("error", reject);
		});
	});

	it("inlines only magic-matching raster images and (sandboxed) SVG", () => {
		expect(safeInlineMime("safe.png", Buffer.from("89504e470d0a1a0a", "hex"))).toBe("image/png");
		expect(safeInlineMime("logo.SVG", Buffer.from("<svg>"))).toBe("image/svg+xml");
		expect(safeInlineMime("attack.html", Buffer.from("<script>alert(1)"))).toBeNull();
		expect(safeInlineMime("fake.png", Buffer.from("<script>alert(1)"))).toBeNull();
	});

	it("serves uploaded SVGs inline under sandbox CSP and forces HTML downloads", async () => {
		const uploadsDir = mkdtempSync(join(tmpdir(), "acb-uploads-sec-"));
		tempDirs.push(uploadsDir);
		writeFileSync(
			join(uploadsDir, "badge.svg"),
			'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
		);
		writeFileSync(join(uploadsDir, "attack.html"), "<script>alert(1)</script>");
		config.uploadsDir = uploadsDir;

		const app = express();
		app.use("/uploads", createUploadsServingRouter());
		server = createServer(app);
		await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("missing test address");
		const baseUrl = `http://127.0.0.1:${address.port}/uploads`;

		const svgRes = await fetch(`${baseUrl}/badge.svg`);
		expect(svgRes.status).toBe(200);
		expect(svgRes.headers.get("content-type")).toMatch(/^image\/svg\+xml\b/);
		expect(svgRes.headers.get("content-disposition")).toBe("inline");
		expect(svgRes.headers.get("content-security-policy")).toContain("sandbox");
		expect(svgRes.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(svgRes.headers.get("x-content-type-options")).toBe("nosniff");

		const htmlRes = await fetch(`${baseUrl}/attack.html`);
		expect(htmlRes.status).toBe(200);
		expect(htmlRes.headers.get("content-type")).toBe("application/octet-stream");
		expect(htmlRes.headers.get("content-disposition")).toBe('attachment; filename="attack.html"');
		expect(htmlRes.headers.get("content-security-policy")).toContain("sandbox");
		expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
	});
});
