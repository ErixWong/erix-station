<script setup lang="ts">
// 目录下拉（issue #84 P5.4）：替换原「项目下拉」。数据源 GET /api/dirs（~/projects/ 一级
// 目录 + running/queued 计数）；选项 = 目录名 + 运行态徽标（●N，N=running+queued，0 不显）；
// 末项「＋ 新建目录」选中即弹 NewDirectoryModal；↻ 一次双刷（/api/dirs + 目录树）。
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useWorkbenchStore, type ApplicationInfo } from '../stores/workbench';

// issue #1240：目录下拉一次取全（页长真值在 store，见 APPLICATIONS_PAGE_SIZE_DEFAULT / 服务端回显），不再挂目录分页条。

// issue #101 P2：用户可见文案走 i18n（sidebar.* / common.*）。
const { t } = useI18n();
const store = useWorkbenchStore();
const emit = defineEmits<{
  (e: 'refresh'): void;
  (e: 'new-application'): void;
}>();

/** 运行态徽标数：跨目录活跃感知的唯一入口（设计文档 §4）。 */
function badge(d: ApplicationInfo): number {
  return (d.running_count ?? 0) + (d.queued_count ?? 0);
}

// issue #1240：目录下拉一次取全（页长真值在 store，见 APPLICATIONS_PAGE_SIZE_DEFAULT / 服务端回显），不再翻页。
// 「选中的目录即使不在这一批里也要保持选中/可见」：见过的目录项按 cwd 缓存，选中项不在返回的这批里时
// 也把它并到选项最前面（否则 select 的 value 会变成一个不存在的 option）；单页取全后只有目录数超过页长时才可能触发。
const known = ref(new Map<string, ApplicationInfo>());
watch(() => store.applications, (list) => {
  if (!list || list.length === 0) return;
  const next = new Map(known.value);
  for (const d of list) next.set(d.cwd, d);
  known.value = next;
}, { immediate: true });

const selectedApplication = computed<ApplicationInfo | null>(() => {
  const cwd = store.applicationCwd;
  if (!cwd) return null;
  return store.applications.find((d) => d.cwd === cwd) ?? known.value.get(cwd) ?? {
    name: cwd.split('/').pop() ?? cwd, cwd, running_count: 0, queued_count: 0,
  };
});

/** 选项列表 = store 取回的一批目录；选中项不在这批里时把它并到最前（保持选中/可见）。 */
const options = computed<ApplicationInfo[]>(() => {
  const sel = selectedApplication.value;
  if (!sel) return store.applications;
  return store.applications.some((d) => d.cwd === sel.cwd) ? store.applications : [sel, ...store.applications];
});

/** issue #1240：目录总数超过服务端实际生效的页长时下拉旁给一行提示（不做目录翻页；阈值真值 = store.applicationsPageSize）。 */
const showOverflowHint = computed(() => store.applicationsTotal > store.applicationsPageSize);

function onChange(e: Event) {
  const el = e.target as HTMLSelectElement;
  const v = el.value;
  if (v === '__new__') {
    el.value = store.applicationCwd ?? ''; // 下拉弹回当前选中，modal 由 SidebarPanel 挂载
    emit('new-application');
    return;
  }
  if (v && v !== store.applicationCwd) store.selectApplication(v);
}
</script>

<template>
  <!-- issue #112：控件收敛——32px 高 / 7px 圆角 / 12px 字号（label 11px）；仅 class 变动，交互不动 -->
  <div class="flex flex-col gap-1">
  <div class="flex items-center gap-1">
    <label class="shrink-0 text-[11px] text-black/50" for="dirSel">{{ t('sidebar.dirLabel') }}</label>
    <select
      id="dirSel"
      class="h-8 min-w-0 flex-1 rounded-[7px] border border-black/20 bg-white px-2 text-[12px]"
      :value="store.applicationCwd ?? ''"
      @change="onChange"
    >
      <option v-if="store.applications.length === 0" value="">{{ t('common.noDir') }}</option>
      <option v-for="d in options" :key="d.cwd" :value="d.cwd">
        {{ d.name }}<template v-if="badge(d) > 0"> ●{{ badge(d) }}</template>
      </option>
      <!-- issue #332：原 `:disabled="store.newDirDisabled"`（平台管理员专用）已随入口拦截拆除——
           没有工位的平台管理员进不到工作台，这里对「有工位的人」恒可用。
           服务端仍有写闸（**2026-10-21 更正**：原先这里写「403」，与代码不符）：无 fde_name 的账号
           POST /api/sessions 返 400 `validation_failed` + `details.field='fde_name'`
           （portal/src/sessions.js:214-222，portal/test/sessions-cwd.test.js:99 钉着）。 -->
      <option value="__new__">{{ t('sidebar.newDirOption') }}</option>
    </select>
    <!-- ↻ 单按钮双刷：store.refreshApplications()（/api/dirs）+ DirectoryTree.reload()（目录树），SidebarPanel 组装 -->
    <button
      type="button"
      :title="t('sidebar.refreshTitle')"
      class="h-8 w-8 shrink-0 rounded-[7px] border border-black/20 bg-black/[.03] text-[12px] hover:bg-black/10"
      @click="emit('refresh')"
    >↻</button>
  </div>
  <!-- issue #1240：目录下拉不再挂分页条；目录数 > 100 时给一行提示（仅列前 100，靠原生 select 滚动） -->
  <p
    v-if="showOverflowHint"
    data-test="dirs-overflow-hint"
    class="text-[11px] leading-[1.4] text-black/50"
  >{{ t('sidebar.dirsOverflowHint', { total: store.applicationsTotal }) }}</p>
  </div>
</template>
