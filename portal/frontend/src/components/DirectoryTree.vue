<script setup lang="ts">
// 目录树面板（issue #84 P5.4，设计文档 §4 左下段）：默认收起（▸ 目录树）；展开后按
// GET /api/files/tree?cwd=&path= 懒加载单层列表——初始只有根一层，点某目录项展开下一层；
// 不跨刷新记忆，reload()（↻ 按钮路径）后回到全折叠；切换 cwd 时树自动归位。
// 根 = 选中目录（= 会话 cwd = jail root，三锚合一）；P6（issue #84）：文件节点点击 emit
// file-click（相对路径），由 SidebarPanel 打开 FilePreviewPanel；目录节点维持折叠语义不变。
import { computed, ref, shallowReactive, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { api, ApiError } from '../api';
import { useAuthStore } from '../stores/auth';
import type { TreeEntry } from '../lib/tree';
import DirTreeNode from './DirTreeNode.vue';
import LoadMore from './LoadMore.vue';

// issue #101 P2：用户可见文案走 i18n（tree.* / common.*）。
const { t } = useI18n();

const props = defineProps<{ cwd: string | null }>();
const emit = defineEmits<{
  (e: 'file-click', path: string): void; // 文件节点相对路径（嵌套为 a/b/c）
  // issue #472：上传成功 ⇒ 磁盘上多了新文件。父级链（SidebarPanel → WorkbenchView）拿它去重判
  // 收工灯（D9：新文件未跟踪 ⇒ 灯该变红，红是进度不是警报）。不重判 = 骗人。
  (e: 'files-changed'): void;
}>();

// issue #472：上传是 per-user 能力位（片 A 的 users.file_upload_enabled，管理台里开）。
// ⚠ **`=== true`，不是「不为 false」**：缺键 = 不知道 = 不显示（旧 `/api/me` / 首登 DTO 漂移时
// 宁可少给一个按钮，不要给一个点了必 403 的按钮）。判据：B-13 三态。
const auth = useAuthStore();
const canUpload = computed(() => auth.user?.file_upload_enabled === true);

const open = ref(false); // 面板展开开关（默认收起）
const childMap = shallowReactive(new Map<string, TreeEntry[]>()); // pathKey → 单层条目
const expandedSet = shallowReactive(new Set<string>()); // 已展开目录（pathKey）
const loadingSet = shallowReactive(new Set<string>()); // 加载中的 pathKey
/**
 * issue #1213 第一片：每个目录自己的 keyset 游标（`pathKey → next_after`）。
 * 非空 = 还有下一页（子项末尾渲染「加载更多」）；缺键 / `null` = 到底（不渲染按钮）。
 * 与 `childMap/expandedSet/loadingSet` 同一模式（同一份状态由 DirectoryTree 持有、透传给节点），
 * 所以 `reload()` 一处清完就全树归位。
 */
const nextAfterMap = shallowReactive(new Map<string, string | null>());
/**
 * issue #1213 第一片（评审返修）：**续页失败的错误按目录存**（`pathKey → message`）。
 * 为何不写全局 `error`：模板里 `v-else-if="error"` 会把**整棵树**替换成一行错误——
 * 可续页失败时已有子项还在屏上，把它们藏掉是倒退。首次加载失败仍走全局 `error`。
 * 下一次 `loadMore` / `reload` 就清掉（重试成功后不该还挂着旧错）。
 */
const moreErrorMap = shallowReactive(new Map<string, string>());
const error = ref('');
/**
 * **代次**：`reload()`（包括 `props.cwd` 变化走的那条路）自增。每次 `load` 开头捕获自己的
 * 代次，响应/错误回来时对上号才写——否则「↻ 之后旧响应晚到」会把旧目录的条目和旧游标
 * 写回到刚清空的树上。
 */
let treeSeq = 0;

/** `GET /api/files/tree` 的响应形状（issue #1213 第一片：多了 `truncated` / `next_after`）。 */
interface TreePage {
  entries?: TreeEntry[];
  truncated?: boolean;
  next_after?: string | null;
}

/**
 * 拉一层目录。`more=true` 时带 `after=<该目录的游标>` 续页（结果**追加**到已有子项尾部）。
 * 游标口径（服务端）：复合游标 `<rank>:<name>`，不透明，前端只原样回传。
 * 续页失败**不**收起目录（已有子项还在，只是多一行错误）。
 */
async function load(path: string, more = false) {
  if (!props.cwd) return;
  const after = more ? nextAfterMap.get(path) ?? null : null;
  const mySeq = treeSeq;
  loadingSet.add(path);
  try {
    // 手拼 query（不用 `URLSearchParams`）：它把 `~` 编成 `%7E`，与既有 URL 字节不一致
    //（既有判据按 `encodeURIComponent` 的写法钉着）。
    let url = `/api/files/tree?cwd=${encodeURIComponent(props.cwd)}&path=${encodeURIComponent(path)}`;
    if (after) url += `&after=${encodeURIComponent(after)}`;
    const data = await api<TreePage>(url);
    // 过期响应（期间 reload / 切了 cwd）：一个字也不写（不写 childMap/nextAfterMap/error）。
    if (mySeq !== treeSeq) return;
    const page = data.entries ?? [];
    childMap.set(path, more ? [...(childMap.get(path) ?? []), ...page] : page);
    nextAfterMap.set(path, data.truncated === true && typeof data.next_after === 'string' ? data.next_after : null);
    moreErrorMap.delete(path); // 这一路径拿回了干净的一页 ⇒ 旧错误清掉
  } catch (e) {
    if (mySeq !== treeSeq) return;
    const message = t('errors.treeLoadFailed', { message: e instanceof Error ? e.message : String(e) });
    if (more) {
      // 续页失败：**已有子项不动**，错误按目录挂在那一行的「加载更多」旁边。
      moreErrorMap.set(path, message);
    } else {
      expandedSet.delete(path); // 首次加载失败：展开态回滚，错误行留在面板顶部
      error.value = message;
    }
  } finally {
    // 过期请求不收 `loadingSet`（reload 已经清过一轮，那之后的 loading 属于新请求）。
    if (mySeq === treeSeq) loadingSet.delete(path);
  }
}

/** 展开目录的子项末尾点了「加载更多」⇒ 拿该目录自己的游标续一页。 */
function loadMore(pathKey: string) {
  if (!nextAfterMap.get(pathKey)) return;
  error.value = '';
  moreErrorMap.delete(pathKey); // 重试先把上一次的续页错误清掉（否则新旧错叠在一起）
  void load(pathKey, true);
}

/** 目录节点点击：展开/收起；首次展开触发下一层懒加载（点一级出一层）。 */
function toggleNode(pathKey: string) {
  error.value = '';
  if (expandedSet.has(pathKey)) {
    expandedSet.delete(pathKey);
    return;
  }
  expandedSet.add(pathKey);
  if (!childMap.has(pathKey)) void load(pathKey);
}

/** 文件节点点击：emit 相对路径（P6 预览，父级 SidebarPanel 打开 modal）。 */
function fileClick(pathKey: string) {
  emit('file-click', pathKey);
}

/** ↻ 双刷之一：清缓存与展开态（全折叠）；面板若开着则重载根层。SidebarPanel 经 ref 调用。 */
function reload() {
  treeSeq += 1; // 在途响应全部作废（旧响应不得写回刚清空的树）
  childMap.clear();
  expandedSet.clear();
  loadingSet.clear();
  nextAfterMap.clear(); // issue #1213：分页游标也跟着归位（否则 ↻ 之后旧游标还会被当下一页的起点）
  moreErrorMap.clear();
  error.value = '';
  if (open.value) void load('');
}
defineExpose({ reload });

// ---------------------------------------------------------------------------
// issue #472：上传（原始字节体直传 `POST /api/files/upload`，零 multipart 依赖）
// ---------------------------------------------------------------------------

/** 与 docs/api/portal.md §4.14 的响应 DTO 同形。 */
interface UploadResult {
  path: string;
  bytes: number;
  overwritten: boolean;
}

const fileInput = ref<HTMLInputElement | null>(null);
const uploading = ref(false);
/** 上传结果行：`busy` / `ok` / `err`（`err` 走 role=alert）。 */
const uploadLine = ref<{ kind: 'busy' | 'ok' | 'err'; text: string } | null>(null);

function uploadUrlFor(name: string, overwrite: boolean): string {
  const q = new URLSearchParams({ cwd: props.cwd ?? '', path: '.', name });
  if (overwrite) q.set('overwrite', '1');
  return `/api/files/upload?${q.toString()}`;
}

/** 字节体上传：**必须走 `api()`**（它带 #255 受限会话跳转、#246 的 details、错误信封与 ApiError.code；
 * 裸 fetch 把这些全丢掉 ⇒ 403/413/409 在前端变成一堆「请求失败」）。 */
function postFile(name: string, file: File, overwrite: boolean): Promise<UploadResult> {
  return api<UploadResult>(uploadUrlFor(name, overwrite), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
}

/** 服务端码 → 文案（只翻译我们**自己发过**的码；其余保留服务端 message，兜底 errors.requestFailed 已在 api() 里做过）。 */
function uploadErrorMessage(e: unknown): string {
  if (e instanceof ApiError) {
    switch (e.code) {
      case 'upload_disabled': return t('tree.upload.errDisabled');
      case 'file_too_large': return t('tree.upload.errTooLarge');
      case 'upload_interrupted': return t('tree.upload.errInterrupted');
      case 'not_found': return t('tree.upload.errNoDir');
      default: break;
    }
    return e.message || t('tree.upload.errGeneric', { status: e.status });
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * 上传单个文件。返回 `'ok'` / `'skip'`（409 而用户不覆盖）；其余失败抛出。
 * ⚠ 409 流程的硬约束（判据 B-14）：**确认之前零请求**——先 `confirm`，确认了才发第二个带
 * `overwrite=1` 的，而且**只对这一个文件**（批量里其余文件各自判自己的 409）。
 */
async function uploadOne(file: File): Promise<'ok' | 'skip'> {
  try {
    await postFile(file.name, file, false);
    return 'ok';
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && e.code === 'file_exists') {
      if (!window.confirm(t('tree.upload.overwriteConfirm', { name: file.name }))) return 'skip';
      await postFile(file.name, file, true);
      return 'ok';
    }
    throw e;
  }
}

function pickFiles() {
  fileInput.value?.click();
}

/** 选完文件：逐个顺次上传（串行 = 服务端同时只有一份 temp，失败也只影响自己那一个）。 */
async function onFilesPicked(ev: Event) {
  const input = ev.target as HTMLInputElement;
  const files = Array.from(input.files ?? []);
  input.value = ''; // 允许再选同一个文件（同名的 change 事件不会再来）
  if (!files.length || !props.cwd) return;
  uploading.value = true;
  uploadLine.value = { kind: 'busy', text: t('tree.upload.busy') };
  let ok = 0;
  let skipped = 0;
  const failures: string[] = [];
  for (const file of files) {
    try {
      if ((await uploadOne(file)) === 'ok') ok += 1;
      else skipped += 1;
    } catch (e) {
      failures.push(`${file.name}: ${uploadErrorMessage(e)}`);
    }
  }
  uploading.value = false;
  if (ok > 0) {
    reload(); // 树里看见新文件
    emit('files-changed'); // 收工灯重判（父级）
  }
  if (failures.length) uploadLine.value = { kind: 'err', text: failures.join('；') };
  else if (ok > 0) uploadLine.value = { kind: 'ok', text: t('tree.upload.success', { count: ok }) };
  else uploadLine.value = { kind: 'ok', text: t('tree.upload.allSkipped', { count: skipped }) };
}

// 切目录：树归位（全折叠 + 清缓存），新目录的根层在面板下次展开时加载。
watch(() => props.cwd, () => reload());
// 首次展开面板：加载根层（path=''）。
watch(open, (v) => { if (v && !childMap.has('') && !loadingSet.has('')) void load(''); });
</script>

<template>
  <!-- issue #112：目录树字号收敛——小节标题 11px/600/0.05em（中文不做 uppercase），行内 11–12px、行高收紧；懒展开交互不动 -->
  <div class="mt-3 border-t border-black/10 pt-2">
    <!-- issue #472：标题行改成 flex——**标题按钮仍是 DOM 里的第一个 button**（既有判据按
         `wrapper.get('button')` 拿它，顺序反过来会让整个旧 spec 假红）。 -->
    <div class="flex items-center gap-1">
      <button
        type="button"
        class="min-w-0 flex-1 rounded px-1 py-[3px] text-left text-[11px] font-semibold tracking-[0.05em] hover:bg-black/5"
        @click="open = !open"
      >{{ open ? '▾' : '▸' }} {{ t('tree.title') }}</button>
      <!-- issue #1143：标题行自己的刷新入口（复用 reload()；!cwd 禁用，与上传按钮同口径） -->
      <button
        type="button"
        data-test="tree-reload"
        class="shrink-0 rounded px-1 py-[2px] text-[11px] text-black/60 hover:bg-black/5 disabled:opacity-50"
        :disabled="!cwd"
        :title="t('tree.reloadHint')"
        :aria-label="t('tree.reloadHint')"
        @click="reload()"
      >↻</button>
      <button
        v-if="canUpload"
        type="button"
        data-test="tree-upload"
        class="shrink-0 rounded px-1 py-[2px] text-[11px] text-black/60 hover:bg-black/5 disabled:opacity-50"
        :disabled="uploading || !cwd"
        :title="t('tree.upload.hint')"
        @click="pickFiles"
      >{{ t('tree.upload.button') }}</button>
      <!-- 隐藏的原生选择器：不自己造文件对话框（可访问性与移动端都靠它） -->
      <input
        v-if="canUpload"
        ref="fileInput"
        data-test="tree-upload-input"
        type="file"
        multiple
        class="hidden"
        @change="onFilesPicked"
      >
    </div>
    <p
      v-if="uploadLine"
      data-test="tree-upload-line"
      :class="uploadLine.kind === 'err' ? 'syserr px-1 py-0.5 text-[11px]' : 'px-1 py-0.5 text-[11px] text-black/50'"
      :role="uploadLine.kind === 'err' ? 'alert' : undefined"
    >{{ uploadLine.text }}</p>
    <div v-if="open" class="mt-1 text-[12px] leading-[1.5]">
      <p v-if="!cwd" class="px-1 py-0.5 text-[11px] text-black/50">{{ t('tree.selectDirFirst') }}</p>
      <p v-else-if="error" class="syserr px-1 py-0.5" role="alert">{{ error }}</p>
      <template v-else>
        <p v-if="loadingSet.has('')" class="px-1 py-0.5 text-[11px] text-black/50">{{ t('common.loading') }}</p>
        <p v-else-if="!childMap.get('')?.length" class="px-1 py-0.5 text-[11px] text-black/50">{{ t('common.emptyDir') }}</p>
        <DirTreeNode
          v-for="e in childMap.get('') ?? []"
          :key="e.name"
          v-bind="e"
          path=""
          :depth="0"
          :child-map="childMap"
          :expanded-set="expandedSet"
          :loading-set="loadingSet"
          :next-after-map="nextAfterMap"
          :toggle-node="toggleNode"
          :file-click="fileClick"
          :load-more="loadMore"
          :more-error-map="moreErrorMap"
        />
        <!-- issue #1213 第一片：根层还有下一页时的「加载更多」（状态同节点透传那一套）。 -->
        <LoadMore
          v-if="nextAfterMap.get('')"
          class="pl-4"
          :has-more="Boolean(nextAfterMap.get(''))"
          :loading="loadingSet.has('')"
          :label="t('tree.loadMore')"
          data-test="tree-load-more"
          @load-more="loadMore('')"
        />
        <!-- 根层续页失败：小字挂在「加载更多」下面，**不**走全局 error（那会把整棵树换成一行错）。 -->
        <p
          v-if="moreErrorMap.get('')"
          class="syserr px-1 py-0.5 pl-4 text-[11px]"
          role="alert"
          data-test="tree-more-error"
        >{{ moreErrorMap.get('') }}</p>
      </template>
    </div>
  </div>
</template>
