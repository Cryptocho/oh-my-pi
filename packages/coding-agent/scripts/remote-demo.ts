import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import {
	RemoteConnection,
	RemoteConnectionError,
	type RemoteAuthenticatedDevice,
	type RemoteComputer,
	remoteWebSocketUrl,
} from "../src/remote/connection";
import { RemoteDesktopController } from "../src/remote/desktop-controller";
import { createRemoteDesktopHost } from "../src/remote/session-host";
import {
	loadRemoteCredential,
	readRemoteConfig,
	remoteCredentialVaultAvailable,
	removeRemoteCredential,
	storeRemoteCredential,
	writeRemoteConfig,
} from "../src/remote/store";
import type { AgentSession } from "../src/session/agent-session";
import type { AgentSessionEvent } from "../src/session/agent-session-events";

const HELP = `OMP Remote 测试桌面（只使用合成会话，不运行模型）。

在普通交互终端运行（首次会询问服务器、显示名和激活码文件路径）：
  bun packages/coding-agent/scripts/remote-demo.ts

配对或换码：
  bun packages/coding-agent/scripts/remote-demo.ts --pair

  --server、--name、--activation-file 可在非交互环境指定首次登记信息。
  --state-dir <目录>      配置留在该目录的 remote-demo 子目录。
                         默认：\${XDG_DATA_HOME:-~/.local/share}/omp-remote/demo。
  --enroll-only           保存测试凭证后退出，暂不配对或注册实例。
  --pair                  为未配对的既有测试设备签发新码；不会重建设备。
  --allow-file-fallback   系统凭证库不可用时，允许用专用目录内的 0600 文件保存凭证。
  --help                 显示帮助。

不要指定日常 OMP 配置目录。激活码只从 0600 文件读取，不要把码粘贴到终端。
配对码只显示在交互终端；重定向或非交互运行时仅写入测试目录的
pairing-code 文件（0600）。请在同一身份的手机上输入。
过期后加 --pair 重跑会签发新码。配对后，打开「测试回声」会话并发送文本。
如果旧电脑已配对但原凭证丢失，请在手机撤销旧测试设备，再用新的独立目录设置。`;

const LABEL = "OMP Remote 测试电脑";
const STARTUP_MS = 35_000;
const REGISTER_MS = 10_000;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

class DemoError extends Error {}
class DemoStopped extends Error {}

function assistant(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "synthetic-echo",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

function createDemoHost(screenshot: ImageContent) {
	const listeners = new Set<(event: AgentSessionEvent) => void>();
	const messageIds = new WeakMap<AgentMessage, string>();
	let sessionId = randomUUID();
	function initialMessages(): AgentMessage[] {
		const toolCallId = randomUUID();
		return [
			assistant([{ type: "text", text: "这是隔离测试会话。发送任意文本即可收到原文回声。" }], "stop"),
			assistant(
				[{ type: "toolCall", id: toolCallId, name: "browser", arguments: { action: "screenshot" } }],
				"toolUse",
			),
			{
				role: "toolResult",
				toolCallId,
				toolName: "browser",
				content: [{ type: "text", text: "示例工具截图" }, screenshot],
				isError: false,
				timestamp: Date.now(),
			},
		];
	}
	let messages = initialMessages();

	function echo(content: string | (TextContent | ImageContent)[]): void {
		const text =
			typeof content === "string"
				? content
				: content
						.filter(part => part.type === "text")
						.map(part => part.text)
						.join("\n");
		const user: AgentMessage = { role: "user", content: text || "［已收到测试图片］", timestamp: Date.now() };
		const response = assistant([{ type: "text", text: text || "已收到图片。" }], "stop");
		// Keep the sample screenshot and a bounded in-memory transcript. Do not write either to logs or disk.
		messages = [...messages.slice(0, 3), ...messages.slice(3).slice(-38), user, response];
		for (const listener of listeners) listener({ type: "message_end", message: response });
	}

	// Only the AgentSession/model boundary is synthetic. Use the real host for projection and actions.
	const session = {
		get messages() {
			return messages;
		},
		agent: {
			get state() {
				return { messages };
			},
			peekSteeringQueue: () => [],
			peekFollowUpQueue: () => [],
			peekUndeliveredQueuedMessages: () => [],
		},
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => "remote-demo",
			getHeader: () => ({ title: "测试回声" }),
			getBranch: () =>
				messages.map(message => {
					let id = messageIds.get(message);
					if (!id) {
						id = randomUUID();
						messageIds.set(message, id);
					}
					return { type: "message", message, id };
				}),
		},
		tokenRate: { rate: () => null },
		isStreaming: false,
		isRunActive: false,
		getContextUsage: () => undefined,
		configuredThinkingLevel: () => undefined,
		getGoalModeState: () => undefined,
		getAvailableModels: () => [],
		getAvailableEffortSelectors: () => [],
		subscribe(listener: (event: AgentSessionEvent) => void) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		async sendCustomMessage() {},
		async sendUserMessage(content: string | (TextContent | ImageContent)[]) {
			echo(content);
		},
		async steer(text: string, images?: ImageContent[]) {
			echo(images?.length ? [{ type: "text", text }, ...images] : text);
		},
		async followUp(text: string, images?: ImageContent[]) {
			echo(images?.length ? [{ type: "text", text }, ...images] : text);
		},
		async abort() {},
	};

	return createRemoteDesktopHost(session as unknown as AgentSession, {
		getAsk: () => undefined,
		answerAsk: () => false,
		getAgents: () => [],
		getTodos: () => [],
		createSession: async authorization => {
			if (authorization && !authorization.isAuthorized()) return undefined;
			sessionId = randomUUID();
			messages = initialMessages();
			return sessionId;
		},
		onControlRequest: () => console.log("收到控制申请，请在所有者手机上处理。"),
	});
}

async function readActivation(file: string): Promise<string> {
	const handle = await fs.open(file, "r").catch(() => {
		throw new DemoError("无法打开激活码文件。请检查文件是否存在并可读。");
	});
	try {
		const stat = await handle.stat();
		if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4096) {
			throw new DemoError("激活码文件必须是仅本人可读的文件（chmod 600），内容仅一行激活码。");
		}
		const code = (await handle.readFile("utf8")).trim();
		if (!code || /\s/.test(code)) throw new DemoError("激活码文件必须只包含一行有效激活码。");
		return code;
	} finally {
		await handle.close();
	}
}

async function readScreenshot(): Promise<ImageContent> {
	const image = Bun.file(new URL("./remote-demo-screenshot.png", import.meta.url));
	const bytes = Buffer.from(
		await image.arrayBuffer().catch(() => {
			throw new DemoError("找不到随脚本提供的示例截图，请从完整的仓库副本运行。");
		}),
	);
	if (!bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
		throw new DemoError("随脚本提供的示例截图不是 PNG。");
	}
	return { type: "image", mimeType: "image/png", data: bytes.toString("base64") };
}

async function beforeDeadline<T>(work: Promise<T>, end: Promise<DemoError | undefined>, ms: number, message: string) {
	const timeout = Promise.withResolvers<never>();
	const timer = setTimeout(() => timeout.reject(new DemoError(message)), ms);
	try {
		return await Promise.race([
			work,
			timeout.promise,
			end.then(error => {
				throw error ?? new DemoStopped();
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

function isComputer(value: unknown): value is RemoteComputer {
	if (!value || typeof value !== "object") return false;
	const computer = value as Record<string, unknown>;
	return (
		typeof computer.computerId === "string" &&
		typeof computer.label === "string" &&
		typeof computer.enabled === "boolean"
	);
}

async function run(): Promise<void> {
	let options: {
		help?: boolean;
		"state-dir"?: string;
		server?: string;
		name?: string;
		"activation-file"?: string;
		"enroll-only"?: boolean;
		pair?: boolean;
		"allow-file-fallback"?: boolean;
	};
	try {
		({ values: options } = parseArgs({
			options: {
				help: { type: "boolean", short: "h" },
				"state-dir": { type: "string" },
				server: { type: "string" },
				name: { type: "string" },
				"activation-file": { type: "string" },
				"enroll-only": { type: "boolean" },
				pair: { type: "boolean" },
				"allow-file-fallback": { type: "boolean" },
			},
		}));
	} catch {
		throw new DemoError("参数无效，请查看 --help。不要将激活码或凭证作为命令参数传入。");
	}
	if (options.help) {
		console.log(HELP);
		return;
	}
	if (options["enroll-only"] && options.pair) throw new DemoError("--enroll-only 和 --pair 不能同时使用。");
	const interactive = process.stdin.isTTY && process.stdout.isTTY;
	const xdgDataHome = process.env.XDG_DATA_HOME;
	const directory = options["state-dir"]
		? path.resolve(options["state-dir"], "remote-demo")
		: path.join(
				xdgDataHome && path.isAbsolute(xdgDataHome) ? xdgDataHome : path.join(os.homedir(), ".local", "share"),
				"omp-remote",
				"demo",
			);
	const screenshot = options["enroll-only"] ? undefined : await readScreenshot();
	await fs.mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
	await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	});
	const directoryStat = await fs.lstat(directory);
	if (!directoryStat.isDirectory() || (directoryStat.mode & 0o077) !== 0)
		throw new DemoError("测试状态目录必须是非链接的 0700 私有目录。");
	const lock = path.join(directory, "running.lock");
	const pairingPath = path.join(directory, "pairing-code");
	const lockHandle = await fs.open(lock, "wx", 0o600).catch(() => {
		throw new DemoError(`无法锁定测试目录。确定没有测试脚本运行后，可清除 ${lock} 再重试。`);
	});

	const end = Promise.withResolvers<DemoError | undefined>();
	const paired = Promise.withResolvers<RemoteComputer>();
	const registered = Promise.withResolvers<boolean>();
	const stop = () => end.resolve(undefined);
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	let connection: RemoteConnection | undefined;
	let controller: RemoteDesktopController | undefined;
	let registerId: string | undefined;

	try {
		await fs.rm(pairingPath, { force: true });
		let config = await readRemoteConfig(directory).catch(() => {
			throw new DemoError("测试设备配置无法读取；请恢复原测试状态目录，或撤销旧测试设备后另建目录。");
		});
		if (!config && options.pair) throw new DemoError("该目录还没有登记的测试设备；请先用 --enroll-only 登记。");
		if (!config && interactive && (!options.server || !options.name?.trim() || !options["activation-file"])) {
			const prompt = createInterface({ input: process.stdin, output: process.stdout });
			try {
				options.server ||= (await prompt.question("服务器 IP 或 wss://IP/v1：")).trim();
				options.name = options.name?.trim() || (await prompt.question("显示名：")).trim();
				options["activation-file"] ||= (await prompt.question("激活码文件路径（不要输入激活码本身）：")).trim();
			} finally {
				prompt.close();
			}
		}
		const address = config?.address ?? options.server;
		if (!address || (!config && (!options.name?.trim() || !options["activation-file"]))) {
			throw new DemoError("首次登记需要 --server、--name 和 --activation-file。查看 --help。");
		}
		let endpoint: string;
		try {
			endpoint = remoteWebSocketUrl(address);
			if (config && options.server && remoteWebSocketUrl(options.server) !== endpoint) {
				throw new DemoError("已登记测试设备的服务器与 --server 不同；请使用原状态目录和服务器。");
			}
		} catch (error) {
			if (error instanceof DemoError) throw error;
			throw new DemoError("服务器地址必须是可信证书的 wss://IP/v1。");
		}
		const client = new RemoteConnection(endpoint);
		connection = client;
		client.onFrame(frame => {
			if (!frame || typeof frame !== "object") return;
			const message = frame as Record<string, unknown>;
			if (message.type === "closed") end.resolve(new DemoError("测试连接已断开；重跑原命令会复用当前设备。"));
			if (message.type === "device_revoked" && message.deviceId === config?.deviceId)
				end.resolve(new DemoError("测试桌面凭证已撤销；请使用新的独立目录重新登记。"));
			if (message.type === "paired" && isComputer(message.computer)) paired.resolve(message.computer);
			if (message.id === registerId && registerId && (message.type === "ok" || message.type === "error")) {
				registered.resolve(message.type === "ok");
			}
			if (message.type === "request" || message.type === "device_revoked") controller?.receive(frame);
		});

		let device: RemoteAuthenticatedDevice;
		if (config) {
			const credential = await loadRemoteCredential(config).catch(() => undefined);
			if (!credential) throw new DemoError("原测试凭证不可用。请解锁原系统凭证库；如已丢失，请先撤销旧测试设备。");
			try {
				device = await beforeDeadline(
					client.authenticate(credential),
					end.promise,
					STARTUP_MS,
					"验证测试设备超时。",
				);
			} catch (error) {
				if (error instanceof RemoteConnectionError && error.code === "invalid_credential") {
					throw new DemoError("原测试凭证已失效；请确认旧设备已撤销，再用新的独立目录登记。");
				}
				throw error;
			}
			if (device.deviceId !== config.deviceId || device.identityId !== config.identityId)
				throw new DemoError("服务器返回了不同的设备，已停止；不会重新激活。");
			console.log("已复用原测试桌面凭证。");
		} else {
			const useVault = await remoteCredentialVaultAvailable();
			if (!useVault && !options["allow-file-fallback"])
				throw new DemoError(
					"未能使用系统凭证库（CI 环境会跳过检测）。请在普通交互终端重试；确认同意用 0600 测试文件保存凭证时，才添加 --allow-file-fallback。",
				);
			const code = await readActivation(options["activation-file"]!);
			const activation = await beforeDeadline(
				client.activate({ code, name: options.name!.trim(), label: LABEL }),
				end.promise,
				STARTUP_MS,
				"激活超时；请检查网络和证书。若服务器已登记设备，可在手机撤销未配对的测试桌面后重试。",
			);
			device = activation.device;
			config = {
				address: endpoint,
				identityId: device.identityId,
				name: device.name,
				deviceId: device.deviceId,
				label: device.label,
				computer: device.computer,
				enabled: device.computer?.enabled ?? true,
				credentialStorage: useVault ? "platform" : "file",
				...(!useVault ? { credential: activation.credential } : {}),
			};
			try {
				if (useVault) await storeRemoteCredential(config, activation.credential);
				await writeRemoteConfig(directory, config);
			} catch {
				if (useVault) await removeRemoteCredential(config).catch(() => {});
				throw new DemoError("测试凭证无法持久保存。请在手机撤销刚登记但未配对的测试设备，检查目录或凭证库后重试。");
			}
			console.log("已登记并保存测试设备凭证。");
		}

		if (!screenshot) {
			console.log("测试凭证已就绪。需要配对时，使用原测试目录加 --pair 重跑。");
			return;
		}
		let computer = device.computer;
		if (options.pair && computer) throw new DemoError("这台测试电脑已经配对，不需要新码。直接用原状态目录启动。");
		if (!computer) {
			const challenge = await beforeDeadline(
				client.pairBegin(config.label),
				end.promise,
				REGISTER_MS,
				"申请配对码超时；重跑可重试。",
			);
			const expires = new Date(challenge.expiresAt).toLocaleTimeString("zh-CN", { hour12: false });
			if (interactive) {
				process.stdout.write(`配对码：${challenge.code}（本地时间 ${expires} 到期）。请在同一身份的手机上输入。\n`);
			} else {
				await fs.writeFile(pairingPath, `${challenge.code}\n`, { mode: 0o600, flag: "wx" });
				console.log(`配对码已写入 ${pairingPath}（本地时间 ${expires} 到期）。请在同一身份的手机上输入。`);
			}
			computer = await beforeDeadline(
				paired.promise,
				end.promise,
				Math.max(1, challenge.expiresAt - Date.now()),
				"配对码已过期。重跑原命令会复用设备并签发新码。",
			);
			await fs.rm(pairingPath, { force: true });
		}
		if (!computer.enabled)
			computer = await beforeDeadline(client.setEnabled(true), end.promise, REGISTER_MS, "启用测试桌面超时。");
		config = { ...config, computer, enabled: true };
		await writeRemoteConfig(directory, config);
		controller = new RemoteDesktopController({
			host: createDemoHost(screenshot),
			instanceId: randomUUID(),
			identityId: config.identityId,
			deviceId: config.deviceId,
			send(frame) {
				if (frame.type === "register") registerId = frame.id;
				client.sendDesktopFrame(frame);
				if (frame.type === "deliver" && frame.payload.type === "ack") {
					console.log(frame.payload.accepted ? "测试桌面已确认操作。" : "测试桌面已拒绝操作；请在手机查看原因。");
				}
			},
		});
		controller.start();
		if (!(await beforeDeadline(registered.promise, end.promise, REGISTER_MS, "实例注册超时；请检查测试服务器。")))
			throw new DemoError("服务器拒绝测试实例注册；请检查配对和设备状态。");
		console.log("测试会话已上线：在手机打开「测试回声」，发送文本或查看示例工具截图。按 Ctrl+C 退出。");
		const reason = await end.promise;
		if (reason) throw reason;
	} finally {
		process.off("SIGINT", stop);
		process.off("SIGTERM", stop);
		controller?.dispose();
		connection?.close();
		await fs.rm(pairingPath, { force: true });
		await lockHandle.close();
		await fs.rm(lock, { force: true });
	}
}

try {
	await run();
} catch (error) {
	if (!(error instanceof DemoStopped)) {
		console.error(
			error instanceof DemoError
				? error.message
				: "测试桌面未能启动。请检查服务器 TLS、测试状态目录和激活码，或用 --help 查看用法。",
		);
		process.exitCode = 1;
	}
}
