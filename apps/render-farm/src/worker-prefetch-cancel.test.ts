import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { VideoTask } from "./protocol";

function videoTask(chunk: number): VideoTask {
	return {
		kind: "video",
		taskId: `job:v${chunk}`,
		jobId: "job",
		chunk,
		fps: 30,
		resolution: [64, 64],
		bpp: 0.1,
		frames: [chunk * 2, chunk * 2 + 2],
		threads: 1,
		files: [],
		upload: {
			key: "out/job.mp4",
			uploadId: "upload",
			firstPart: 1,
			partLimit: 1,
			partTarget: 5 * 1024 * 1024,
			stashKey: "stash/job/0",
		},
		audio: null,
		hls: null,
	};
}

function writeFakeEngine(dir: string, engineLog: string, releaseFirst: string) {
	const engineBin = join(dir, "fake-engine");
	writeFileSync(
		engineBin,
		`#!/usr/bin/env bun
import { appendFileSync, existsSync, watch } from "node:fs";
const log = ${JSON.stringify(engineLog)};
const release = ${JSON.stringify(releaseFirst)};
const releaseDir = ${JSON.stringify(dir)};
const decoder = new TextDecoder();
let buffer = "";
const reply = (message: unknown) => {
	process.stdout.write(JSON.stringify(message) + "\\n");
};
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let newline = buffer.indexOf("\\n");
	while (newline >= 0) {
		const line = buffer.slice(0, newline);
		buffer = buffer.slice(newline + 1);
		newline = buffer.indexOf("\\n");
		if (!line.trim()) continue;
		const message = JSON.parse(line);
		if (message.op === "warm") {
			reply({ id: message.id, ok: true, result: {} });
			continue;
		}
		if (message.op !== "video") {
			reply({ id: message.id, ok: false, error: "unknown op" });
			continue;
		}
		appendFileSync(log, JSON.stringify({ frames: message.frames }) + "\\n");
		reply({ progress: 1 });
		if (message.frames[0] === 0) {
			await new Promise((resolve) => {
				if (existsSync(release)) {
					resolve();
					return;
				}
				const watcher = watch(releaseDir, () => {
					if (!existsSync(release)) return;
					watcher.close();
					resolve();
				});
			});
		}
		reply({ id: message.id, ok: false, error: "test engine finished" });
	}
}
`,
	);
	chmodSync(engineBin, 0o755);
	return engineBin;
}

function renderedFrames(engineLog: string) {
	return Bun.file(engineLog)
		.text()
		.then((log) =>
			log
				.trim()
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line).frames as number[]),
		);
}

function spawnWorker(dir: string, engineBin: string, port: number | undefined) {
	if (port === undefined) throw new Error("coordinator has no port");
	return Bun.spawn(["bun", join(import.meta.dir, "worker.ts")], {
		cwd: dir,
		env: {
			...process.env,
			RF_COORDINATOR_URL: `http://127.0.0.1:${port}`,
			RF_ENGINE_BIN: engineBin,
			RF_WORK_DIR: join(dir, "work"),
			RF_SLOTS: "1",
			RF_AUDIO_SLOTS: "0",
			RF_PREFETCH_LEAD_MS: "60000",
			RF_S3_ENDPOINT: "http://127.0.0.1:9",
			RF_S3_BUCKET: "media",
			RF_S3_ACCESS_KEY_ID: "key",
			RF_S3_SECRET_ACCESS_KEY: "secret",
			RF_S3_URL_STYLE: "path",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
}

describe("prefetch cancellation", () => {
	test("a cancelled prefetched chunk is not rendered after the current chunk finishes", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rf-prefetch-cancel-"));
		const engineLog = join(dir, "engine.log");
		const releaseFirst = join(dir, "release-first");
		const engineBin = writeFakeEngine(dir, engineLog, releaseFirst);

		const reservedSeen = Promise.withResolvers<void>();
		const firstWork = Promise.withResolvers<void>();
		const prefetchWork = Promise.withResolvers<void>();
		const workAfterFirst = Promise.withResolvers<void>();
		let cancelPrefetch = false;
		let polls = 0;

		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				if (url.pathname === "/work") {
					const body = (await request.json()) as { prefetch?: boolean };
					polls++;
					if (body.prefetch) {
						prefetchWork.resolve();
						return Response.json({ task: videoTask(1), finished: [] });
					}
					if (polls === 1) {
						firstWork.resolve();
						return Response.json({ task: videoTask(0), finished: [] });
					}
					workAfterFirst.resolve();
					return Response.json({ task: null, finished: [] });
				}
				if (url.pathname === "/heartbeat") {
					const body = (await request.json()) as {
						running?: { taskId: string; phase?: string }[];
					};
					if (
						body.running?.some(
							(entry) =>
								entry.taskId === "job:v1" && entry.phase === "reserved",
						)
					) {
						cancelPrefetch = true;
						reservedSeen.resolve();
					}
					return Response.json({
						finished: [],
						cancel: cancelPrefetch ? ["job:v1"] : [],
					});
				}
				return Response.json({ ok: true });
			},
		});

		const worker = spawnWorker(dir, engineBin, server.port);
		try {
			await firstWork.promise;
			await prefetchWork.promise;
			await reservedSeen.promise;
			writeFileSync(releaseFirst, "go");
			await workAfterFirst.promise;
			const rendered = await renderedFrames(engineLog);
			expect(rendered.some((frames) => frames[0] === 0)).toBe(true);
			expect(rendered.some((frames) => frames[0] === 2)).toBe(false);
		} finally {
			worker.kill();
			await worker.exited;
			server.stop(true);
		}
	});

	test("a prefetch cancelled before /work returns is dropped on arrival", async () => {
		const dir = mkdtempSync(join(tmpdir(), "rf-prefetch-inflight-"));
		const engineLog = join(dir, "engine.log");
		const releaseFirst = join(dir, "release-first");
		const engineBin = writeFakeEngine(dir, engineLog, releaseFirst);

		const firstWork = Promise.withResolvers<void>();
		const prefetchStarted = Promise.withResolvers<void>();
		const cancelDelivered = Promise.withResolvers<void>();
		const workAfterFirst = Promise.withResolvers<void>();
		const releasePrefetch = Promise.withResolvers<void>();
		let cancelPrefetch = false;
		let polls = 0;

		const server = Bun.serve({
			port: 0,
			async fetch(request) {
				const url = new URL(request.url);
				if (url.pathname === "/work") {
					const body = (await request.json()) as { prefetch?: boolean };
					polls++;
					if (body.prefetch) {
						prefetchStarted.resolve();
						await releasePrefetch.promise;
						return Response.json({ task: videoTask(1), finished: [] });
					}
					if (polls === 1) {
						firstWork.resolve();
						return Response.json({ task: videoTask(0), finished: [] });
					}
					workAfterFirst.resolve();
					return Response.json({ task: null, finished: [] });
				}
				if (url.pathname === "/heartbeat") {
					if (cancelPrefetch) cancelDelivered.resolve();
					return Response.json({
						finished: [],
						cancel: cancelPrefetch ? ["job:v1"] : [],
					});
				}
				return Response.json({ ok: true });
			},
		});

		const worker = spawnWorker(dir, engineBin, server.port);
		try {
			await firstWork.promise;
			await prefetchStarted.promise;
			cancelPrefetch = true;
			await cancelDelivered.promise;
			releasePrefetch.resolve();
			writeFileSync(releaseFirst, "go");
			await workAfterFirst.promise;
			const rendered = await renderedFrames(engineLog);
			expect(rendered.some((frames) => frames[0] === 0)).toBe(true);
			expect(rendered.some((frames) => frames[0] === 2)).toBe(false);
		} finally {
			releasePrefetch.resolve();
			worker.kill();
			await worker.exited;
			server.stop(true);
		}
	});
});
