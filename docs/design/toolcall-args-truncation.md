# qwen3.8-flash-next: the tool_calls argument stream is truncated early (when args > ~4KB)

> **Language:** English · [简体中文](toolcall-args-truncation.zh.md)

> **Open observation item · English (authoritative) — this is the owning page for erix-station#426.** The finding and
> the reproduction command are what this page owns and what stays current; the evidence (model name, gateway
> stack, upstream engine fingerprint, byte thresholds, timings) was measured on 2026-10-24 and is a value of
> that day — re-run the script below before you act on a number here.
> **Archive note (2026-10-28)**: this file and `-repro.py` originally lay in the `fde_station/` top level, **outside the repo**,
> untouched for two weeks after 10-24. They are now checked in under the existing rules. Tracking ticket: **erix-station#426**
> (upstream gateway side, not changeable from this site; this ticket is an observation + a hand-off). Original location: `fde_station/toolcall-truncation-report.md` · `fde_station/toolcall-truncation-repro.py`.
> Re-test: `python3 docs/design/toolcall-args-truncation-repro.py --shape nested --bytes 6000 --reps 3`.

**Report time**: 2026-10-24 15:00 UTC (local 23:00)
**Gateway**: a self-hosted one-api gateway `/v1` (the hostname is in the cold layer `~/projects/docs/station-dev-machine.md`; forensics facts preserved: `nginx/1.29.7 + one-api/new-api`, response header `X-Oneapi-Request-Id`)
**Model**: `qwen3.8-flash-next`
**Upstream engine (per `system_fingerprint`)**: `vllm-0.30.1rc1.dev558+g0cbac6cd1-pp3-a23a86f6`
**Reporter environment**: client pi 1.20 (OpenAI `/v1/chat/completions` streaming); the reproduction script is `toolcall-args-truncation-repro.py` in this directory (pure stdlib, no dependencies)

---

## 1. One-sentence conclusion

**In the same SSE stream, the reasoning chunks stream out completely, and the `tool_calls` arguments break right as they start streaming (only the first 10–31 characters come out): no `finish_reason`, no `[DONE]`, no usage chunk.** The HTTP status is still 200. The client can only judge it as a truncated stream (Node/undici reports `terminated`). The trigger is **a tool-argument schema of the "array-of-objects" nested shape with a long argument string (≳4KB)**; the same-length content with a flat schema is completely normal.

---

## 2. Business impact

In one of our long sessions (writing code continuously), **every time the model wants to call the `edit` tool (`{path, edits:[{oldText,newText}]}`, newText being a new code block), it dies 100% at this point**, and 3 client retries all die at the same point, showing up as "this session cannot edit files at all".

Within the same session, `bash` (flat `{command,timeout}`), `read`, and `grep` are all normal → the session context, the token count, and the client are all fine.

Statistics (over 12k tool calls locally, failure rate by tool):

| tool | arg shape | success | failure (stream truncation / connection error) |
|---|---|---|---|
| `bash` | flat `{command}` | 3672 | 2 |
| `read` | flat `{path}` | 267 | 0 |
| **`edit`** | **nested `{edits:[{oldText,newText}]}`** | **391** | **41** |
| `write` | flat `{path, content}` | 115 | 2 |

Failures spiked sharply in time after 10-24 12:00 UTC (in the same hour, other sessions also hit 4 occurrences of `Connection error.` and `500 {"code":"http_request_failed","message":"请求上游地址失败"}` — the gateway's own Chinese "upstream-address request failed" message). On the same day during 06:00–08:00 UTC, **the same edit tool with a 37 KB payload completed normally** → this indicates a recent regression/degradation, not that our client schema was always incompatible.

---

## 3. Minimal reproduction (runs directly)

```bash
export RELAY_KEY=sk-xxxx
python3 toolcall-truncation-repro.py --shape nested --bytes 6000 --reps 3   # FAIL
python3 toolcall-truncation-repro.py --shape flat   --bytes 20000 --reps 3  # PASS
```

Request body (the key parts, `tool_choice` set to `required` to guarantee the tool-call path is taken):

```json
{
  "model": "qwen3.8-flash-next",
  "max_tokens": 32000,
  "stream": true,
  "stream_options": {"include_usage": true},
  "tool_choice": "required",
  "tools": [{
    "type": "function",
    "function": {
      "name": "edit",
      "description": "Edit a file with exact text replacement",
      "parameters": {
        "type": "object",
        "properties": {
          "path":  {"type": "string"},
          "edits": {"type": "array", "items": {"type": "object",
                    "properties": {"oldText": {"type": "string"},
                                   "newText": {"type": "string"}},
                    "required": ["oldText", "newText"]}}
        },
        "required": ["path", "edits"]
      }
    }
  }],
  "messages": [{"role": "user", "content": "Call the edit tool with path /tmp/x.js and ONE edit whose newText is exactly the text below verbatim:\n```\n<about 6 KB of text>\n```"}]
}
```

### The last few frames of a failing stream (verbatim; note `arguments` dies right at the start)

```
data: {"id":"chatcmpl-b04e68c9f765d754",...,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"/x"}}]},"logprobs":null,"finish_reason":null,"token_ids":null}]}

data: {"id":"chatcmpl-b04e68c9f765d754",...,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":".js"}}]},"logprobs":null,"finish_reason":null,"token_ids":null}]}

data: {"id":"chatcmpl-b04e68c9f765d754",...,"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":", \"edits\": "}}]},"logprobs":null,"finish_reason":null,"token_ids":null}]}

<the connection is closed here: no finish_reason=tool_calls, no data: [DONE], no usage frame>
```

**Note the break point**: it stops exactly after `{"path": "/tmp/x.js", "edits": `, i.e. **right where it is about to start emitting the first element of the nested array**.

### Failing request IDs used for localization (all the same payload, `X-Oneapi-Request-Id`)

| time (UTC) | X-Oneapi-Request-Id | result |
|---|---|---|
| 10-24 14:42:20 | `20261024224219915077284uCIIKgMe` | stream breaks at the 31st character of args |
| 10-24 14:57:25 | `20261024225725974201641lF1mAISo` | same as above (args=31, 29–41s) |

---

## 4. Controlled-variable experiments (3 runs each)

Model / prompt / max_tokens / tool count all identical, changing only **one** variable.

### 4.1 Argument length (nested schema, everything else unchanged)

| newText size | pass | observation |
|---|---|---|
| 0.9 KB | 3/3 | normal |
| 1.9 KB | 3/3 | normal |
| 2.8 KB | 2/3 | starts to fail intermittently |
| 3.8 KB | 1/3 | |
| 4.5 KB | **0/5** | all args stop at 10–31 characters |
| 5.8 KB | **0/3** | |
| 9.9 KB | **0/3** | |

### 4.2 Schema shape (the same 5.8 KB text, only the schema changed)

| schema | result |
|---|---|
| nested `edits:[{oldText,newText}]` | **1/3 pass** |
| flat `{path, content}` (same-length content) | **3/3 pass** |
| flat `{path, content}`, **20 KB** | **3/3 pass** (77/115/62 s, full `finish_reason=tool_calls` + usage) |
| flat `{command}`, **40 KB** | **3/3 pass** (111 s) |

→ **not the total output length, not the SSE chunk size, not a timeout**: a 40 KB flat argument (111 s to generate) passes; a 6 KB nested argument breaks at 15 s.

### 4.3 Splitting into multiple array elements does not help either

The same 5.8 KB, cut into 4 `edits[0..3]` elements (1.4 KB each): **0/3 pass** → the deciding factor is **the total length of the nested args**, not the length of any single field.

### 4.4 Other variables (nested + 5.8 KB, all **fail**, i.e. unrelated to these factors)

- `reasoning_effort: "none"` (thinking fully off) → still fails
- Compressing the content to a single line, removing all `\n` → still fails
- 5800 characters of plain `x` (no structure, no newlines) → still fails
- Growing the prompt from 1.3k to 25k tokens → only slightly worsens the threshold (small arguments still 2/3 pass), **not** the main cause

### 4.5 Non-streaming

The same request with `"stream": false` → after 12–13 s **`RemoteDisconnected` (the connection is closed, no response body at all)**; on the gateway side it sometimes returns directly
`500 {"code":"http_request_failed","message":"请求上游地址失败","type":"system_error"}` (the gateway's own Chinese "upstream-address request failed" message).

### 4.6 Same gateway, same schema, swap the model

| model | nested schema + 5.8 KB args |
|---|---|
| `qwen3.8-flash-next` | **0/3** |
| `kimi-for-coding` | **3/3 pass** (28–35 s, full args + usage) |
| `deepseek-flash` | request errors (that key has no permission / is unavailable, not included in the conclusion) |

---

## 5. 归因：是网关还是 vLLM？

**目前证据只能推到"网关之后的那条 `qwen3.8-flash-next` serving 通道"，但三条独立证据都指向 vLLM 侧的 tool-call 解析/流式路径，网关大概率只是受害者：**

1. **断点是结构化的，不是字节/时间相关的。** 每次断都停在 `"edits": ` 之后、嵌套数组第一个元素开始之前。反向代理按缓冲/超时截断不会恰好对齐 JSON 结构边界；vLLM 的 tool-call parser（`tool_call_parser`，hermes/qwen 之类）**开始解析数组元素**的位置正是这个点。
2. **同样长度/同样时长的扁平参数 40 KB、111 s 都能完整通过同一条网关连接** → 排除 nginx/one-api 的缓冲、`proxy_read_timeout`、SSE 分片大小这类通用限制。
3. **同网关换模型（kimi-for-coding）同 schema 同长度 3/3 通过** → 排除网关到客户端的链路、排除 schema 本身不被支持。
4. 非流式下是 **`RemoteDisconnected` / 上游 500 `http_request_failed`「请求上游地址失败」**——这是网关连不上/被上游掐断的表现，方向是 **网关 → vLLM**，与"vLLM 处理该请求时 worker/请求级异常退出"一致。
5. 间歇性"偶发能过"（4 KB 档 1/3、2/3）与**多实例/多 worker 路由**一致：某些实例（或某版本实例）有此问题。

**残留不确定性**（我们看不到服务端，无法排除）：网关对这条通道单独配了缓冲或超时；或网关↔该上游之间的中间层（LB/侧车）问题。

### 请上游帮忙做的三个判定实验（任一即可定死）

1. **直连 vLLM 绕过网关**跑 `toolcall-truncation-repro.py --shape nested --bytes 6000`：
   `RELAY_BASE=http://<vllm-host>:<port>/v1`。若同样断 → **vLLM 侧确认**；若完整返回 → 回头查该通道的网关/LB 配置。
2. **查 vLLM 侧日志**（第 3 节两个请求 ID 对应时刻，UTC 14:42:20 与 14:57:25）：请重点看 tool-call / structured-output 解析是否抛异常、请求是否被 retracted、worker 是否重启/OOM。
3. **临时关掉 tool-call 解析**（去掉 `--tool-call-parser`，或换 `--enable-auto-tool-choice` 之外的解析器）再跑同一请求：若不再截断，即为解析器问题，可直接定位到版本 `0.30.1rc1.dev558+g0cbac6cd1`（并请与上一个可用 build 对比——我们 10-24 06:00–08:00 UTC 之前用同一 payload 37 KB 都能跑通，说明是这之间的回归）。

---

## 6. 我们这边的临时规避（不需要上游改动）

1. 让模型把大改动拆成多次小 `edit`：**单次调用 args ≤ ~2 KB**（实测 3/3 稳定）。
2. 整文件重写改用 `write`（扁平 `{path, content}`）：20–40 KB 实测可用。
3. 应急可临时切到 `kimi-for-coding`（该场景 3/3 通过，延迟约 2 倍）。

（注：客户端重试对这个故障**无用**——同一 payload 是确定性的，重试只是重复烧 token。）

---

## 附：本目录文件

- `toolcall-args-truncation-repro.py` — 复现脚本（Python 3.8+，仅标准库）。`--shape nested|flat|both`、`--bytes`、`--reps`、`--no-stream`、`--raw`（把失败 SSE 原文写到 `failed.sse`）。
  判据：`PASS = 收到 finish_reason=tool_calls 且 args 长度 ≥ 期望的 90%`。
