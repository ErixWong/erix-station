// 收工灯的数据层（issue #359 / 决策 §7 D9，P0b）。形状照 `usePreviewPorts.ts`：
// 每次调用新建（不是模块级单例）、闭包 `reqSeq` 竞态守卫、30s 轮询 + 回前台即刷、`onScopeDispose` 收摊。
//
// 本层只管"取数与作废"，**显示口径一律在 `lib/gitLight.ts`**（那里钉"⚪ 不得显绿"）。
// 为什么不缓存 TTL / 不在这里判色：判色有两处就会漂移，前端只做一层兜底（旧后端回归时也不许洗成绿）。
import { computed, onScopeDispose, ref } from 'vue';
import { api } from '../api';
import {
  gitLightDisplay,
  gitLightPath,
  parseGitLightPayload,
  toGitLightApiError,
  type GitLightApiError,
  type GitLightPayload,
} from '../lib/gitLight';

export interface UseGitLightOptions {
  /** 当前目录（`~/projects/<name>` 形，与 store.applicationCwd 同口径）。返回空 ⇒ 不发请求（没选目录）。 */
  cwd: () => string | null | undefined;
}

/** 本地新鲜度上限（与 `portal/src/gitlight.js` 的 `GIT_LIGHT_FRESH_MS` 同值）。 */
export const GIT_LIGHT_FRESH_MS = 60_000;
/** 单次请求超时：挂死的请求不许让旧绿一直亮着（#1277 评审必修项）。 */
export const GIT_LIGHT_FETCH_TIMEOUT_MS = 10_000;
/** 本地时钟节拍：payload 到点过期要自己落灰，不必等下一次轮询/响应。 */
const CLOCK_TICK_MS = 1_000; // 1s 一拍：到点（>60s）最迟 1s 内落灰，代价只是一个改 ref 的空转

export function useGitLight(options: UseGitLightOptions) {
  // `rawPayload` = 上一次**成功**响应；对外暴露的 `payload` 是它经本地新鲜度过滤后的值。
  // 为什么用**本地收到时刻**判超龄而不是 `checked_at`：`checked_at` 是服务端时钟，客户端时钟偏了
  // 就永远「过期」或永远「新鲜」；本地收到时刻只跟本地时钟比，不受两端时差影响。
  const rawPayload = ref<GitLightPayload | null>(null);
  const receivedAtMs = ref<number | null>(null);
  const nowMs = ref(Date.now());
  const loading = ref(false);
  const error = ref<GitLightApiError | null>(null);

  // #1277：拿不到新鲜证据就没资格显绿（D9 硬口径）。两条都走这里：
  //   ① 请求失败/超时 ⇒ `rawPayload` 直接清空；
  //   ② 超过 60s 没拿到新的成功响应（轮询被挂住、标签页休眠、请求 pending）⇒ 到点自动落灰。
  const payload = computed<GitLightPayload | null>(() => {
    const p = rawPayload.value;
    const at = receivedAtMs.value;
    if (!p || at === null) return null;
    if (nowMs.value - at > GIT_LIGHT_FRESH_MS) return null;
    return p;
  });
  const loaded = computed(() => payload.value !== null);

  let reqSeq = 0; // 迟到响应不得覆盖新目录的结果（切目录 = 换问题）

  /** 换目录/换上下文时调用：作废在途请求并清掉旧结论（旧目录的绿不许顶到新目录头上）。 */
  function reset(): void {
    reqSeq++;
    rawPayload.value = null;
    receivedAtMs.value = null;
    error.value = null;
    loading.value = false;
  }

  async function load(): Promise<void> {
    const cwd = options.cwd();
    if (!cwd) { reset(); return; }
    const mySeq = ++reqSeq;
    loading.value = true;
    error.value = null;
    // 超时用 AbortController 掐掉请求（`api()` 自己不带超时）：pending 的请求不许把旧结论一直挂在屏上。
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), GIT_LIGHT_FETCH_TIMEOUT_MS);
    try {
      const raw = await api<unknown>(gitLightPath(cwd), { signal: ctrl.signal });
      if (mySeq !== reqSeq) return;
      const parsed = parseGitLightPayload(raw);
      if (parsed) {
        rawPayload.value = parsed;
        receivedAtMs.value = Date.now();
      } else {
        // 载荷形状不认识 ⇒ 当"没检查"处理（宁可灰，不拿不认识的东西显绿）。
        rawPayload.value = null;
        receivedAtMs.value = null;
        error.value = { status: 200, code: 'bad_payload', message: 'git-light payload unrecognized' };
      }
    } catch (err) {
      if (mySeq !== reqSeq) return;
      error.value = toGitLightApiError(err);
      // #1277：请求失败 / 超时 ⇒ **不沿用旧结论**（与旧 usePreviewPorts 口径分叉，这是 D9 硬要求）：
      // 拿不到新鲜证据就没资格继续挂着上一轮的绿。清掉 payload ⇒ `gitLightDisplay(null)` ⇒ ⚪ 灰 + unknown，
      // tooltip 仍带本次错误码（视图把 error 单独传进 Badge）。
      rawPayload.value = null;
      receivedAtMs.value = null;
    } finally {
      clearTimeout(timeout);
      if (mySeq === reqSeq) loading.value = false;
    }
  }

  // 自动保鲜：30s 轮询 + 回到前台立即刷（页面上挂着不动也能见到 run 后的结果）。
  // 页面隐藏时不轮询（不打扰服务端、也不给睡眠标签攒请求）。
  const pollTimer = setInterval(() => {
    if (typeof document === 'undefined' || document.visibilityState === 'visible') void load();
  }, 30_000);
  const onVisible = () => {
    if (document.visibilityState === 'visible') void load();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible);
  // 本地时钟：payload 到点（>60s）就落灰，不等下一次轮询或响应。
  const clockTimer = setInterval(() => { nowMs.value = Date.now(); }, CLOCK_TICK_MS);

  onScopeDispose(() => {
    reqSeq++; // 卸载：在途响应作废
    clearInterval(pollTimer);
    clearInterval(clockTimer);
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible);
  });

  return {
    payload,
    loading,
    loaded,
    error,
    /** 显示口径（唯一的判色入口）：`{ state, reasonKey, needsAction }`。 */
    display: computed(() => gitLightDisplay(payload.value)),
    load,
    reset,
  };
}
