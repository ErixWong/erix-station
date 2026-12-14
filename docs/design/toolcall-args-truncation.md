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

## 5. Attribution: gateway or vLLM?

**Current evidence reaches only as far as "the `qwen3.8-flash-next` serving channel behind the gateway"; but three independent pieces of evidence all point to vLLM's tool-call parsing / streaming path, and the gateway is most likely just a victim:**

1. **The break point is structural, not byte- or time-related.** Every break stops after `"edits": `, before the first element of the nested array begins. A reverse proxy truncating on buffer/timeout would not align exactly with a JSON structural boundary; the position where vLLM's tool-call parser (`tool_call_parser`, hermes/qwen and the like) **starts parsing the array elements** is exactly this point.
2. **Flat arguments of the same length / duration — 40 KB, 111 s — pass completely through the same gateway connection** → this rules out generic limits such as nginx/one-api buffering, `proxy_read_timeout`, and SSE chunk size.
3. **Same gateway, swap the model (kimi-for-coding), same schema and length, 3/3 pass** → this rules out the gateway-to-client link and rules out the schema itself being unsupported.
4. In non-streaming mode it is **`RemoteDisconnected` / an upstream 500 `http_request_failed` 「请求上游地址失败」** (the upstream gateway's own Chinese message) — this is the gateway failing to connect / being cut off by the upstream; the direction is **gateway → vLLM**, consistent with "a worker/request exits abnormally while vLLM is handling the request".
5. The intermittent "occasionally passes" (1/3, 2/3 at the 4 KB tier) is consistent with **multi-instance / multi-worker routing**: certain instances (or instances of certain versions) have this problem.

**Residual uncertainty** (we cannot see the server side, cannot rule it out): the gateway has a buffer or timeout configured specifically for this channel; or a problem in a middle layer (LB / sidecar) between the gateway and that upstream.

### Three decisive experiments we ask upstream to run (any one pins it down)

1. **Connect to vLLM directly, bypassing the gateway**, run `toolcall-truncation-repro.py --shape nested --bytes 6000`:
   `RELAY_BASE=http://<vllm-host>:<port>/v1`. If it breaks the same way → **confirmed on the vLLM side**; if it returns completely → go back and check the gateway/LB config for this channel.
2. **Check the vLLM-side logs** (at the moments of the two request IDs in §3, UTC 14:42:20 and 14:57:25): please focus on whether tool-call / structured-output parsing throws, whether requests are retracted, and whether workers restart / OOM.
3. **Temporarily disable tool-call parsing** (drop `--tool-call-parser`, or switch to a parser other than under `--enable-auto-tool-choice`) and rerun the same request: if it no longer truncates, it is a parser problem, directly localized to version `0.30.1rc1.dev558+g0cbac6cd1` (and please compare with the last working build — before 10-24 06:00–08:00 UTC we ran the same payload at 37 KB through fine, indicating a regression introduced in between).

---

## 6. Our temporary workarounds (no upstream change needed)

1. Have the model split large changes into multiple small `edit`s: **args ≤ ~2 KB per call** ([measured] 3/3 stable).
2. Switch whole-file rewrites to `write` (flat `{path, content}`): 20–40 KB [measured] usable.
3. For emergencies, temporarily switch to `kimi-for-coding` (3/3 pass in this scenario, ~2× latency).

(Note: client retries are **useless** for this fault — the same payload is deterministic, so retrying only burns tokens again.)

---

## Appendix: files in this directory

- `toolcall-args-truncation-repro.py` — the reproduction script (Python 3.8+, standard library only). `--shape nested|flat|both`, `--bytes`, `--reps`, `--no-stream`, `--raw` (writes the failing SSE verbatim to `failed.sse`).
  Criterion: `PASS = received finish_reason=tool_calls and the args length ≥ 90% of the expected`.
