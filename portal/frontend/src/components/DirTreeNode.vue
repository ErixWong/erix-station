<script setup lang="ts">
// 目录树节点（递归组件，按文件名自引用）：行缩进按 depth；目录点击展开/收起下一层
// （懒加载由父级 DirectoryTree.toggleNode 触发：点一级出一层）；文件/目录图标区分；
// 文件节点点击 → 父级 DirectoryTree.fileClick（P6 issue #84：emit file-click 打开预览 modal）。
// 状态（childMap/expandedSet/loadingSet）由 DirectoryTree 持有并透传，保证 ↻ 与切目录时全树归位。
import { useI18n } from 'vue-i18n';
import type { TreeEntry } from '../lib/tree';
import LoadMore from './LoadMore.vue';

// issue #101 P2：用户可见文案走 i18n（common.emptyDir）。
const { t } = useI18n();

const props = defineProps<TreeEntry & {
  path: string; // 父路径（'' = 根层）
  depth: number;
  childMap: Map<string, TreeEntry[]>;
  expandedSet: Set<string>;
  loadingSet: Set<string>;
  /** issue #1213 第一片：每个目录自己的 keyset 游标（有值 = 还有下一页，子项末尾渲染「加载更多」）。 */
  nextAfterMap: Map<string, string | null>;
  /** 续页失败的错误（评审返修）：按目录存，只该目录附近显示一行小字，**不**写全局 error。 */
  moreErrorMap: Map<string, string>;
  toggleNode: (pathKey: string) => void;
  fileClick: (pathKey: string) => void;
  loadMore: (pathKey: string) => void;
}>();

// 节点键 = 相对路径（根层子节点即名字；嵌套为 a/b/c）。节点生命周期内静态。
const nodeKey = props.path ? `${props.path}/${props.name}` : props.name;

/** 节点点击：目录维持折叠语义（toggleNode）；文件 emit 预览（fileClick）。 */
function onClick() {
  if (props.type === 'dir') props.toggleNode(nodeKey);
  else props.fileClick(nodeKey);
}
</script>

<template>
  <!-- issue #112：行字号 12px / 行高收紧（py 1px）；图标 11px；缩进与懒展开交互不动 -->
  <div>
    <button
      type="button"
      class="flex w-full items-center gap-1 rounded px-1 py-[1px] text-left text-[12px] leading-[1.5] hover:bg-black/5"
      :style="{ paddingLeft: 4 + props.depth * 14 + 'px' }"
      @click="onClick"
    >
      <span class="shrink-0 text-[11px]">{{ props.type === 'dir' ? (props.expandedSet.has(nodeKey) ? '📂' : '📁') : '📄' }}</span>
      <span class="truncate">{{ props.name }}</span>
      <span v-if="props.loadingSet.has(nodeKey)" class="text-[11px] text-black/50">…</span>
    </button>
    <div v-if="props.type === 'dir' && props.expandedSet.has(nodeKey)">
      <!-- issue #1213 第一片：子项**不因 loading 藏掉**——续页（加载更多）时已有子项必须留在屏上
           （旧形状只在首次展开时 loading，那时本来没有子项；现在 loadingSet 也覆盖续页）。 -->
      <p
        v-if="!props.loadingSet.has(nodeKey) && !props.childMap.get(nodeKey)?.length"
        class="text-[11px] text-black/50"
        :style="{ paddingLeft: 18 + props.depth * 14 + 'px' }"
      >{{ t('common.emptyDir') }}</p>
      <DirTreeNode
        v-for="c in props.childMap.get(nodeKey) ?? []"
        :key="nodeKey + '/' + c.name"
        v-bind="c"
        :path="nodeKey"
        :depth="props.depth + 1"
        :child-map="props.childMap"
        :expanded-set="props.expandedSet"
        :loading-set="props.loadingSet"
        :next-after-map="props.nextAfterMap"
        :more-error-map="props.moreErrorMap"
        :toggle-node="props.toggleNode"
        :file-click="props.fileClick"
        :load-more="props.loadMore"
      />
      <!-- 续页失败：已有子项留在屏上（不动 childMap），只在「加载更多」前面多一行小字。 -->
      <p
        v-if="props.moreErrorMap.get(nodeKey)"
        class="syserr text-[11px]"
        role="alert"
        data-test="tree-more-error"
        :style="{ marginLeft: 18 + props.depth * 14 + 'px' }"
      >{{ props.moreErrorMap.get(nodeKey) }}</p>
      <!-- issue #1213 第一片：该目录还有下一页 ⇒ 子项末尾一行「加载更多」；到底了整行不渲染。 -->
      <LoadMore
        v-if="props.nextAfterMap.get(nodeKey)"
        :has-more="Boolean(props.nextAfterMap.get(nodeKey))"
        :loading="props.loadingSet.has(nodeKey)"
        :label="t('tree.loadMore')"
        :style="{ marginLeft: 18 + props.depth * 14 + 'px' }"
        data-test="tree-load-more"
        @load-more="props.loadMore(nodeKey)"
      />
    </div>
  </div>
</template>
