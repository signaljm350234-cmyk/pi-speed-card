# pi-speed-card

[Pi Coding Agent](https://github.com/badlogic/pi-mono) 的流式速度卡片扩展：在编辑器上方显示一个实时小框，
报告 **TTFT（首字延迟）**、**tok/s（生成速度）**、**输出 token 数** 和 **速率趋势折线**。

```
╭─ ◆ 流式速度 ──────────────── sicau-api/DeepSeek-V4.1-Flash ─╮
│ 首字 1.49s  正文 1.49s  速率 82.7 tok/s  输出 27 tok  趋势 ▅█▂▃▃▄▃▂▅ │
╰──────────────────────────────────────────────────────────────╯
```

## 特性

- **实时状态机**：`◇ 等待首字`（带秒表）→ `◆ 流式速度`（滑窗速率 + 迷你波形）→ `◇ 流式速度`（定格最后读数）→ `✕ 请求失败`
- **首字 / 正文 分开计**：首字含思考 token，正文是第一段可见文本（只差很大时才显示）
- **攒包检测**：网关把整条流攒完一次吐完时，速率会算出天文数字；检测到后用整段请求时长估算并加 `≈` 前缀
- **估算自校准**：provider 上报 `usage.output` 时用「实际/估算」比值做 EMA 修正
- **跨会话趋势**：每轮写一行到 `~/.pi/agent/llm-speed-history.jsonl`，卡片显示迷你趋势线，`/speed` 显示最近 12 轮水平条形图（每行带精确数值）
- **宽度自适应**：24–76 列，窄屏按优先级丢弃次要字段而不是截断破坏边框；CJK 宽度用 `visibleWidth` 计算
- **主题跟随**：颜色全部取自当前 Pi 主题（dark/light/自定义都可）

## 安装

把 `tok-speed.ts` 复制到 Pi 的扩展目录：

```powershell
# Windows
Copy-Item .\tok-speed.ts "$env:USERPROFILE\.pi\agent\extensions\tok-speed.ts"
```

```bash
# macOS / Linux
cp tok-speed.ts ~/.pi/agent/extensions/tok-speed.ts
```

然后在 Pi 里 `/reload`（或重启）。无需构建、无需依赖安装——Pi 用 jiti 直接加载 `.ts` 扩展。

## 命令

| 命令 | 作用 |
|---|---|
| `/speed` | 最近一次 + 本会话累计 + 最近 12 轮速率条形图 |
| `/speed on\|off\|toggle` | 显隐卡片 |
| `/speed clear` | 清空持久化的测速历史 |

`/speed` 的趋势图（最近 12 轮，每行一轮，精确值在右侧）：

```
速率趋势（tok/s，最近 12 轮）
   1  ████████████████████████████   205.5
   2  █████                           40.4
   3  ███████████████████████        168.3
   4  ██████████████████████████     189.3
   5  ██████████████                  99.1
   6  ███                             23.8
   7  ██████                          44.9
   8  █████                           36.6
   9  █████████                       64.2
  10  ███████                         51.2
  11  ██                              12.8
  12  █████                           39.3
  旧 → 新 · 最近 12 轮 · 最新 39.3 · 均 81.3 · 峰 205.5 tok/s
```

## 指标口径

| 指标 | 定义 |
|---|---|
| 首字 | `before_provider_request`（请求发出）→ 第一个流式 token（含思考） |
| 正文 | 同上 → 第一段可见文本（`text_start` / `text_delta`） |
| 速率 | 首字之后的生成阶段 token/s；流式中是 1.2s 滑动窗口，结束后用 `usage.output ÷ 生成时长` 校准 |
| 输出 | provider 上报的 `usage.output` 优先，否则按字符估算（加 `~` 前缀） |

`output < 8 tok` 的请求（标题生成、上下文压缩、缓存预热）不计入统计与趋势。

## 配色阈值

| 首字 | 速率 |
|---|---|
| ≤0.9s 绿 · ≤2.5s 蓝 · ≤6s 黄 · 更长 红 | ≥40 绿 · ≥15 蓝 · ≥6 黄 · 更低 红 |

## 文件

- `tok-speed.ts` — 扩展本体（单文件，无 npm 依赖，只 import `node:*` 与 Pi 的 `@earendil-works/pi-tui` / `@earendil-works/pi-coding-agent` 类型）
- 运行时数据：`~/.pi/agent/llm-speed-history.jsonl`（JSONL，每轮一行：`{ts,ttftMs,tps,tokens,model}`，超过 600 行自动截断）

## 说明

Pi 的扩展通过 jiti 加载，因此 `@earendil-works/pi-tui` 等裸模块说明符由 Pi 的加载器注入；单独用 node 运行本文件不成立。

## License

MIT
