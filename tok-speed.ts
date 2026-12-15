/**
 * tok-speed — 编辑器上方的「流式速度」卡片（TTFT / TTFC / tok·s⁻¹ / 迷你波形）。
 *
 * 位置：~/.pi/agent/extensions/tok-speed.ts
 *
 * ╭─ ◆ 流式速度 ──────────────── sicau-api/DeepSeek-V4.1-Flash ─╮
 * │ 首字 0.78s  正文 1.42s  速率 48.6 tok/s  输出 1.2k tok  ▂▃▅▆▇█ │
 * ╰──────────────────────────────────────────────────────────────╯
 *
 * 指标定义
 *   首字 = before_provider_request → 第一个流式 token（含思考）
 *   正文 = → 第一段可见正文（text_start / text_delta）
 *   速率 = 首字之后的生成阶段 token/秒；流式中是 1.2s 滑动窗口，结束后用
 *          provider 上报的 usage.output ÷ 生成时长校准
 *   输出 = provider 上报值优先，否则按字符估算（加 ~ 前缀）
 *   攒包 = 网关把整段流攒完再一次吐完时，速率只能按整段请求窗口算（加 ≈ 前缀）
 *
 * 命令
 *   /speed              最近一次 + 本会话累计 + 速率趋势柱状图
 *   /speed on|off|toggle 显隐卡片
 *   /speed clear        清空持久化的测速历史
 *
 * 历史：每轮完成后写一行到 ~/.pi/agent/llm-speed-history.jsonl（跨会话），
 * 卡片在空闲时显示最近几轮的迷你趋势线，/speed 显示柱状图。
 */
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const WIDGET_KEY = "speed-card";
const HISTORY_FILE = join(homedir(), ".pi", "agent", "llm-speed-history.jsonl");
const CJK_RE = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef\u3000-\u303f]/g;
const SPARK = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];

const SAMPLE_MS = 150; // 波形采样间隔
const MAX_PTS = 120; // 保留的采样点数
const SPARK_PTS = 20; // 波形宽度（列）
const HISTORY_MAX = 60; // 保留的历史轮次（跨会话持久化）
const MIN_RECORD_TOKENS = 8; // 小于此值的请求（标题生成/压缩等）不进统计
const RENDER_MS = 90; // 流式中的重绘节流
const TICK_MS = 200; // 空闲等待/波形刷新的定时器间隔

type Phase = "idle" | "waiting" | "stream" | "error";
type Pt = { t: number; tokens: number };
type Tui = { requestRender(force?: boolean): void };

/** 持久化到 JSONL 的一轮测速记录（跨会话保存趋势） */
interface HistoryRecord {
	ts: number; // Date.now()
	ttftMs: number;
	tps: number;
	tokens: number;
	model: string;
}

interface RunResult {
	ttftMs: number;
	ttfcMs: number;
	tps: number;
	tokens: number;
	e2eMs: number;
	model: string;
	estimated: boolean;
	/** 流式被服务器攒包后一次吐完，速率只能按整段请求窗口估算 */
	burst: boolean;
}

const now = () => performance.now();

/** 粗略 token 估算：CJK 约 1 token/字，拉丁约 1 token/3.6 字符。 */
function estimateTokens(text: string): number {
	if (!text) return 0;
	const cjk = text.match(CJK_RE)?.length ?? 0;
	return cjk + (text.length - cjk) / 3.6;
}

function fmtTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 10_000) return `${(n / 1000).toFixed(1)}k`;
	if (n >= 1000) return `${(n / 1000).toFixed(2)}k`;
	return `${Math.round(n)}`;
}

const fmtSec = (ms: number) => `${(ms / 1000).toFixed(2)}s`;

function padTo(text: string, width: number): string {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

function tpsColor(v: number): string {
	if (v >= 40) return "success";
	if (v >= 15) return "accent";
	if (v >= 6) return "warning";
	return "error";
}

function ttftColor(ms: number): string {
	if (ms <= 900) return "success";
	if (ms <= 2500) return "accent";
	if (ms <= 6000) return "warning";
	return "error";
}

/** 尾部 spanMs 窗口内的平均速度（tok/s）。 */
function windowSpeed(pts: Pt[], spanMs: number): number {
	if (pts.length < 2) return 0;
	const last = pts[pts.length - 1]!;
	let first = pts[0]!;
	for (let i = pts.length - 1; i >= 0; i--) {
		first = pts[i]!;
		if (last.t - first.t > spanMs) break;
	}
	const dt = (last.t - first.t) / 1000;
	return dt > 0.05 ? Math.max(0, last.tokens - first.tokens) / dt : 0;
}

/** 最近 SPARK_PTS 个样本速率画成的迷你波形。 */
function sparkLine(pts: Pt[], maxWidth: number): string {
	const rates: number[] = [];
	for (let i = 1; i < pts.length; i++) {
		const a = pts[i - 1]!;
		const b = pts[i]!;
		const dt = (b.t - a.t) / 1000;
		if (dt > 0) rates.push(Math.max(0, (b.tokens - a.tokens) / dt));
	}
	const tail = rates.slice(-Math.min(SPARK_PTS, Math.max(0, maxWidth)));
	if (tail.length < 2) return "";
	const scale = Math.max(30, ...tail);
	return tail
		.map((r) => SPARK[Math.min(SPARK.length - 1, Math.max(0, Math.round((r / scale) * (SPARK.length - 1))))]!)
		.join("");
}

/** 把一组速率值画成迷你折线（用于“最近几轮”趋势）。 */
function sparkFromRates(rates: number[], maxWidth: number): string {
	const tail = rates.slice(-Math.min(maxWidth, Math.max(0, maxWidth)));
	if (tail.length < 2) return "";
	const scale = Math.max(30, ...tail);
	return tail
		.map((r) => SPARK[Math.min(SPARK.length - 1, Math.max(0, Math.round((r / scale) * (SPARK.length - 1))))]!)
		.join("");
}

/**
 * 多行柱状图：每列一轮，底部对齐，用 ▁▂▃▄▅▆▇█ 四分段拼柱。
 * 已包含左侧刻度和底部时间轴。
 */
function renderBars(values: number[], maxCols: number, rows = 4): string[] {
	const picked = values.slice(-Math.max(1, maxCols));
	if (picked.length === 0) return [];
	const peak = Math.max(...picked);
	const scale = peak > 0 ? peak : 1;
	const levels = picked.map((v) => Math.round((v / scale) * rows * SPARK.length));
	const COL = 1; // 每轮 1 列，数字看下面那行
	const out: string[] = [];
	for (let r = 0; r < rows; r++) {
		let line = "";
		for (const lvl of levels) {
			const base = (rows - 1 - r) * SPARK.length;
			const sub = lvl - base;
			const cell = sub <= 0 ? " " : SPARK[Math.min(SPARK.length - 1, sub - 1)]!;
			line += cell.repeat(COL);
		}
		const midVal = Math.round((peak * (rows - r - 0.5)) / rows);
		const label = r === 0 ? String(Math.round(peak)) : r === Math.ceil(rows / 2) ? String(midVal) : "";
		out.push(`${label.padStart(5)} │${line.replace(/ +$/, "")}`);
	}
	out.push(`  ${String(0).padStart(3)} └${"─".repeat(Math.max(1, picked.length * COL))}`);
	const latest = picked[picked.length - 1]!;
	const avg = picked.reduce((a, b) => a + b, 0) / picked.length;
	out.push(`        最近 ${picked.length} 轮（旧→新）· 最新 ${latest.toFixed(1)} · 均 ${avg.toFixed(1)} · 峰 ${peak.toFixed(1)}`);
	return out;
}

/** 从 JSONL 读出最近若干轮的速率（跨会话）。 */
function loadHistoryRates(): number[] {
	try {
		if (!existsSync(HISTORY_FILE)) return [];
		const lines = readFileSync(HISTORY_FILE, "utf8").split("\n").filter(Boolean);
		const out: number[] = [];
		for (const line of lines.slice(-400)) {
			try {
				const r = JSON.parse(line) as HistoryRecord;
				if (typeof r?.tps === "number" && r.tps > 0) out.push(r.tps);
			} catch {
				/* 跳过坏行 */
			}
		}
		return out.slice(-HISTORY_MAX);
	} catch {
		return [];
	}
}

/** 追加一条记录，并在文件过长时自动截断。 */
function appendHistoryRecord(rec: HistoryRecord): void {
	try {
		appendFileSync(HISTORY_FILE, `${JSON.stringify(rec)}\n`, "utf8");
		const lines = readFileSync(HISTORY_FILE, "utf8").split("\n").filter(Boolean);
		if (lines.length > 600) {
			writeFileSync(HISTORY_FILE, `${lines.slice(-HISTORY_MAX * 2).join("\n")}\n`, "utf8");
		}
	} catch {
		/* 写失败不影响测速 */
	}
}

/** 清空持久化的历史记录。 */
function clearHistoryFile(): void {
	try {
		if (existsSync(HISTORY_FILE)) writeFileSync(HISTORY_FILE, "", "utf8");
	} catch {
		/* ignore */
	}
}

export default function (pi: ExtensionAPI) {
	let visible = true;
	let phase: Phase = "idle";
	let reqAt = 0; // 请求发出时刻
	let firstAt = 0; // 第一个 token
	let firstTextAt = 0; // 第一段正文
	let lastAt = 0; // 最后一个 delta
	let estTokens = 0;
	let reportedTokens = 0;
	let pts: Pt[] = [];
	let lastSampleAt = 0;
	let lastRenderAt = 0;
	let lastRun: RunResult | undefined;
	let prevTps = 0;
	let errorNote: string | undefined;
	// 估算校准系数：provider 上报 usage 后，用「实际/估算」的比值做 EMA，
	// 使下次 provider 不上报时更接近真值（不同分词器每字 token 数不一样）。
	let tokenScale = 1;
	const agg = { runs: 0, tokens: 0, genMs: 0, ttftMs: 0, best: 0 };
	// 最近若干轮的速率（跨会话，从 llm-speed-history.jsonl 恢复）
	let history: number[] = [];

	let ctxRef: any; // 最近一次事件上下文（render 用它读主题/model）
	let activeTui: Tui | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;

	const repaint = () => activeTui?.requestRender();

	const startTicker = () => {
		if (timer) return;
		timer = setInterval(() => {
			if (phase === "waiting" || phase === "stream") repaint();
			else stopTicker();
		}, TICK_MS);
	};

	const stopTicker = () => {
		if (timer) clearInterval(timer);
		timer = undefined;
	};

	const tokensSoFar = () => (reportedTokens > 0 ? reportedTokens : estTokens * tokenScale);

	const beginRequest = () => {
		phase = "waiting";
		reqAt = now();
		firstAt = 0;
		firstTextAt = 0;
		lastAt = 0;
		estTokens = 0;
		reportedTokens = 0;
		pts = [];
		lastSampleAt = reqAt;
		lastRenderAt = 0;
		errorNote = undefined;
		startTicker();
		repaint();
	};

	const sample = (t: number, force = false) => {
		if (!force && t - lastSampleAt < SAMPLE_MS) return;
		pts.push({ t, tokens: tokensSoFar() });
		if (pts.length > MAX_PTS) pts.shift();
		lastSampleAt = t;
	};

	/* ------------------------------ 绘制 ------------------------------ */

	const render = (width: number): string[] => {
		const ctx = ctxRef;
		const theme = ctx?.ui?.theme;
		if (!theme) return [];
		const frame = (s: string) => theme.fg("border", s);

		const total = Math.max(24, Math.min(width, 76));
		const inner = total - 2;

		const streaming = phase === "stream";
		const waiting = phase === "waiting";
		const failed = phase === "error";

		/* ---- 上边框：╭─ ◆ 流式速度 ──── provider/model ─╮ ---- */
		const title = streaming ? "◆ 流式速度" : waiting ? "◇ 等待首字" : failed ? "✕ 请求失败" : "◇ 流式速度";
		const live = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : "";
		const modelRaw = live || lastRun?.model || "";
		const headW = visibleWidth(`─ ${title} `);
		const modelBudget = Math.max(0, inner - headW - 4);
		const model = modelRaw ? truncateToWidth(modelRaw, Math.min(modelBudget, Math.floor(inner / 2)), "…") : "";
		const tailW = visibleWidth(model ? ` ${model} ─` : " ─");
		const fillW = Math.max(0, inner - headW - tailW);
		const top =
			frame("╭─ ") +
			theme.fg(streaming ? "accent" : failed ? "error" : "muted", theme.bold(title)) +
			frame(` ${"─".repeat(fillW)} `) +
			theme.fg("dim", model) +
			frame(" ─╮");

		/* ---- 中段：指标 ---- */
		type Item = { label: string; value: string; color: string; optional?: boolean };
		const items: Item[] = [];
		const curTps = streaming ? windowSpeed(pts, 1200) : 0;

		if (waiting) {
			const waited = now() - reqAt;
			items.push({ label: "首字", value: `${fmtSec(waited)}…`, color: waited > 5000 ? "warning" : "muted" });
		} else if (streaming) {
			const ttft = firstAt ? firstAt - reqAt : 0;
			items.push({ label: "首字", value: fmtSec(ttft), color: ttftColor(ttft) });
			if (firstTextAt && firstTextAt - firstAt > 30) {
				items.push({ label: "正文", value: fmtSec(firstTextAt - reqAt), color: "muted", optional: true });
			}
			items.push({
				label: "速率",
				value: curTps > 0.5 ? `${curTps.toFixed(1)} tok/s` : "…",
				color: curTps > 0.5 ? tpsColor(curTps) : "dim",
			});
			items.push({ label: "输出", value: `${reportedTokens > 0 ? "" : "~"}${fmtTokens(tokensSoFar())} tok`, color: "text", optional: true });
		} else if (failed) {
			items.push({
				label: "失败",
				value: (errorNote ?? "请求未返回内容").split("\n")[0] ?? "",
				color: "error",
			});
		} else if (lastRun) {
			const r = lastRun;
			items.push({ label: "首字", value: fmtSec(r.ttftMs), color: ttftColor(r.ttftMs) });
			if (r.ttfcMs) items.push({ label: "正文", value: fmtSec(r.ttfcMs), color: "muted", optional: true });
			const trend =
				prevTps > 0 && Math.abs(r.tps - prevTps) / prevTps >= 0.12
					? r.tps > prevTps
						? theme.fg("success", " ▲")
						: theme.fg("warning", " ▼")
					: "";
			items.push({ label: "速率", value: `${r.burst ? "≈" : ""}${r.tps.toFixed(1)} tok/s`, color: tpsColor(r.tps) });
			if (trend) items[items.length - 1]!.value += trend;
			items.push({
				label: "输出",
				value: `${r.estimated ? "~" : ""}${fmtTokens(r.tokens)} tok`,
				color: "muted",
				optional: true,
			});

			// 空闲时的「最近几轮速率趋势」小折线（至少 2 轮才有意义）
			if (history.length >= 2) {
				const hist = sparkFromRates(history, SPARK_PTS);
				if (hist) items.push({ label: "趋势", value: hist, color: "accent", optional: true });
			}
		} else {
			items.push({ label: "状态", value: "等待下一次输出", color: "muted" });
		}

		const build = (list: Item[]) =>
			" " + list.map((it) => `${theme.fg("dim", it.label)} ${theme.fg(it.color, it.value)}`).join("  ");
		let shown = items;
		let body = build(shown);
		for (let i = shown.length - 1; i >= 0 && visibleWidth(body) > inner; i--) {
			if (shown[i]!.optional) {
				shown = shown.filter((_, idx) => idx !== i);
				body = build(shown);
			}
		}

		if (streaming) {
			const spark = sparkLine(pts, SPARK_PTS);
			if (spark && inner - visibleWidth(body) >= visibleWidth(spark) + 2) {
				body = padTo(body, inner - visibleWidth(spark) - 1) + theme.fg("accent", spark) + " ";
			}
		}

		body = padTo(truncateToWidth(body, inner, "…"), inner);
		const bottom = frame(`╰${"─".repeat(inner)}╯`);

		return [top, frame("│") + body + frame("│"), bottom].map((line) =>
			truncateToWidth(line, width, "", true),
		);
	};

	const attach = (ctx: any) => {
		ctxRef = ctx;
		if (!ctx?.hasUI) return;
		if (!visible) {
			ctx.ui.setWidget(WIDGET_KEY, undefined);
			return;
		}
		ctx.ui.setWidget(
			WIDGET_KEY,
			(tui: Tui) => {
				activeTui = tui;
				return {
					render: (width: number) => render(width),
					invalidate: () => {},
					dispose: () => {
						stopTicker();
						if (activeTui === tui) activeTui = undefined;
					},
				};
			},
			{ placement: "aboveEditor" },
		);
	};

	/* ------------------------------ 事件 ------------------------------ */

	pi.on("session_start", (_event, ctx) => {
		phase = "idle";
		reqAt = 0;
		firstAt = 0;
		firstTextAt = 0;
		lastAt = 0;
		estTokens = 0;
		reportedTokens = 0;
		pts = [];
		lastRun = undefined;
		prevTps = 0;
		tokenScale = 1;
		errorNote = undefined;
		agg.runs = 0;
		agg.tokens = 0;
		agg.genMs = 0;
		agg.ttftMs = 0;
		agg.best = 0;
		history = loadHistoryRates();
		stopTicker();
		attach(ctx);
	});

	pi.on("model_select", (_event, ctx) => {
		ctxRef = ctx;
		repaint();
	});

	// 请求真正发出的时刻（比 message_start 更早，也覆盖重试）
	pi.on("before_provider_request", (_event, ctx) => {
		ctxRef = ctx;
		beginRequest();
	});

	pi.on("message_update", (event, ctx) => {
		ctxRef = ctx;
		const msg: any = event.message;
		if (msg?.role !== "assistant") return;
		const ev: any = (event as any).assistantMessageEvent;
		if (!ev || typeof ev.type !== "string") return;

		if (!reqAt) beginRequest();
		const t = now();
		if (!firstAt) {
			firstAt = t;
			phase = "stream";
			lastRenderAt = 0;
		}
		if (!firstTextAt && (ev.type === "text_start" || ev.type === "text_delta")) firstTextAt = t;
		lastAt = t;

		const out = msg.usage?.output;
		if (typeof out === "number" && out > 0) reportedTokens = out;
		if (ev.type === "text_delta" || ev.type === "thinking_delta" || ev.type === "toolcall_delta") {
			estTokens += estimateTokens(typeof ev.delta === "string" ? ev.delta : "");
		}

		sample(t);
		if (t - lastRenderAt >= RENDER_MS) {
			lastRenderAt = t;
			repaint();
		}
	});

	pi.on("message_end", (event, ctx) => {
		ctxRef = ctx;
		const msg: any = event.message;
		if (msg?.role !== "assistant") return;
		if (!reqAt) return;

		const end = now();
		const failed = msg.stopReason === "error" || msg.stopReason === "aborted";
		const out = msg.usage?.output;
		const reported = typeof out === "number" && out > 0;
		const finalTokens = reported ? out : estTokens * tokenScale;
		const genEnd = lastAt || end;

		// 生成窗口：首字到达 → 消息结束。有些中转/网关会把整个流攒完再一次吐完，
		// 这时 delta 时间戳聚在几毫秒内，速度会算成天文数字，只能退回整段请求时长。
		let genWindow = firstAt ? genEnd - firstAt : 0;
		let burst = false;
		if (firstAt && genWindow < 120 && finalTokens > 3) {
			genWindow = Math.max(120, end - reqAt);
			burst = true;
		}
		const ttftMs = firstAt ? firstAt - reqAt : 0;

		if (firstAt && finalTokens >= MIN_RECORD_TOKENS) {
			sample(genEnd, true);
			// 用本轮 provider 上报值校准估算系数（样本太小时不动）
			if (reported && estTokens >= 20) {
				const ratio = out / estTokens;
				if (ratio > 0.2 && ratio < 3) tokenScale = tokenScale * 0.7 + ratio * 0.3;
			}
			const model =
				msg.provider && msg.model
					? `${msg.provider}/${msg.model}`
					: ctx?.model
						? `${ctx.model.provider}/${ctx.model.id}`
						: "";
			if (lastRun) prevTps = lastRun.tps;
			lastRun = {
				ttftMs,
				ttfcMs: firstTextAt ? firstTextAt - reqAt : 0,
				tps: finalTokens / (genWindow / 1000),
				tokens: finalTokens,
				e2eMs: end - reqAt,
				model,
				estimated: !reported,
				burst,
			};
			agg.runs += 1;
			agg.tokens += finalTokens;
			agg.genMs += genWindow;
			agg.ttftMs += ttftMs;
			agg.best = Math.max(agg.best, lastRun.tps);
			history.push(lastRun.tps);
			if (history.length > HISTORY_MAX) history.shift();
			appendHistoryRecord({
				ts: Date.now(),
				ttftMs: Math.round(ttftMs),
				tps: Number(lastRun.tps.toFixed(2)),
				tokens: Math.round(finalTokens),
				model,
			});
		} else if (failed) {
			errorNote = typeof msg.errorMessage === "string" && msg.errorMessage ? msg.errorMessage : "请求失败";
		}

		phase = failed ? "error" : "idle";
		reqAt = 0;
		firstAt = 0;
		firstTextAt = 0;
		lastAt = 0;
		stopTicker();
		repaint();
	});

	pi.on("turn_end", (_event, ctx) => {
		ctxRef = ctx;
		repaint();
	});

	// 安全网：上游卡住（无 message_end）时不要让卡片永远停在「等待首字」
	pi.on("agent_end", (_event, ctx) => {
		ctxRef = ctx;
		if (phase === "waiting") {
			phase = "error";
			errorNote = "请求未返回内容";
			reqAt = 0;
			firstAt = 0;
			firstTextAt = 0;
			lastAt = 0;
			stopTicker();
			repaint();
		}
	});

	pi.on("session_shutdown", (_event, ctx) => {
		stopTicker();
		activeTui = undefined;
		if (ctx?.hasUI) ctx.ui.setWidget(WIDGET_KEY, undefined);
	});

	/* ------------------------------ 命令 ------------------------------ */

	pi.registerCommand("speed", {
		description: "流式速度卡片：/speed 统计+趋势，/speed on|off|toggle|clear",
		handler: async (args, ctx) => {
			const arg = (args ?? "").trim().toLowerCase();
			if (arg === "") {
				const lines: string[] = [];
				if (lastRun) {
					const r = lastRun;
					lines.push(
						`最近  ${r.burst ? "≈" : ""}${r.tps.toFixed(1)} tok/s（${r.estimated ? "估算" : "provider"}）· ${fmtTokens(r.tokens)} tok · 首字 ${fmtSec(r.ttftMs)}${r.ttfcMs ? ` · 正文 ${fmtSec(r.ttfcMs)}` : ""} · 端到端 ${fmtSec(r.e2eMs)}`,
					);
					if (r.model) lines.push(`模型  ${r.model}`);
				} else {
					lines.push("最近  暂无测量");
				}
				if (agg.runs > 0) {
					const avg = agg.genMs > 0 ? agg.tokens / (agg.genMs / 1000) : 0;
					lines.push(
						`会话  ${agg.runs} 次 · ${fmtTokens(agg.tokens)} tok · 均速 ${avg.toFixed(1)} tok/s · 峰值 ${agg.best.toFixed(1)} tok/s · 首字均值 ${fmtSec(agg.ttftMs / agg.runs)}`,
					);
					// 速率趋势图（至少 3 轮才有趋势可看）
					if (history.length >= 3) {
						lines.push("", "速率趋势（tok/s）", ...renderBars(history, 40, 4));
					}
				}
				ctx.ui.notify(lines.join("\n"), "info");
				return;
			}
			if (arg !== "on" && arg !== "off" && arg !== "toggle") {
				if (arg === "clear") {
					clearHistoryFile();
					history = [];
					agg.runs = 0;
					agg.tokens = 0;
					agg.genMs = 0;
					agg.ttftMs = 0;
					agg.best = 0;
					prevTps = 0;
					repaint();
					ctx.ui.notify("测速历史已清空", "info");
					return;
				}
				ctx.ui.notify("用法：/speed [on|off|toggle|clear]", "warning");
				return;
			}
			visible = arg === "on" ? true : arg === "off" ? false : !visible;
			attach(ctx);
			ctx.ui.notify(`速度卡片已${visible ? "开启" : "关闭"}`, "info");
		},
	});
}
