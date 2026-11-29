// issue #816 第⑤步「只看模型看到的」模式的纯逻辑（无 DOM、无 i18n、无 store 依赖 ⇒ 可单测）。
//
// 口径（照 #816 契约，别扩大）：「模型看到的」= **折叠区间以摘要表示**。引擎侧把落在
// `session.folds[]` 的 `from..to`（闭区间）内的区间折走、不再逐条进 prompt，只留一条摘要。
// 本模式据此在**流渲染层**把区间内的条目隐藏，并用**一条边界条目**代表该摘要——
// ⚠ 它**不等于**「逐条 prompt 成员关系」（`foldLedgerMessages` 做的是 `partOf` 分片归并，与这件事无关）。
import type { StreamEntry } from '../stores/workbench';
import type { FoldEntry } from './foldIndex';

/** 边界条目的判别字面量（与 StreamEntry 各 kind 区分开；它只活在视图计算属性里）。 */
export const MODEL_VIEW_BOUNDARY_KIND = 'model-view-boundary';

/**
 * 呈现专用的「边界条目」：代表一条折叠（折叠区间在模型侧只剩这一条摘要）。
 *
 * ⚠ **它不是消息**（#816 判据 2）：它**不进** `store.entries`／`messages` 数组、**不占** `seq`、
 * **不参与** `renderedIds` 去重、**不影响**「会话消息数」一类计数（那些都数 `store.entries` 里
 * `kind==='msg'` 的条目，而本类型只在 StreamPanel 的 `displayItems` 计算属性里瞬时存在）。
 */
export interface ModelViewBoundary {
  kind: typeof MODEL_VIEW_BOUNDARY_KIND;
  /** 稳定视图 key（只用于 `:key`，与消息 id/seq 无关）。 */
  id: string;
  fold: FoldEntry;
  /** 会话 id（点边界条目「查看原文」按 (会话, 折叠自身轮号) 调既有端点用）。 */
  sessionId: string | null;
}

/** StreamPanel 的渲染单元 = 既有条目 ∪ 边界条目（边界只在模型视图开启时出现）。 */
export type ModelViewItem = StreamEntry | ModelViewBoundary;

/** 条目所属轮号（仅 msg/reasoning/folded 携带；其余 kind 或缺位 ⇒ null ⇒ 无法归位）。 */
function entryRound(en: StreamEntry): number | null {
  if (en.kind === 'msg' || en.kind === 'reasoning' || en.kind === 'folded') {
    const r = (en as { round?: number }).round;
    return typeof r === 'number' && Number.isFinite(r) ? r : null;
  }
  return null;
}

/** `round` 是否落在任一折叠的 `from..to` 闭区间内（两端都必须是有限数才判）。 */
function inAnyFold(round: number | null, folds: FoldEntry[]): boolean {
  if (round === null) return false;
  return folds.some(
    (f) =>
      typeof f.from === 'number' &&
      Number.isFinite(f.from) &&
      typeof f.to === 'number' &&
      Number.isFinite(f.to) &&
      round >= f.from &&
      round <= f.to,
  );
}

/**
 * 构造模型视图的渲染列表。
 *
 * - `enabled === false`：原样返回 `entries`（关闭态与开启前逐条一致）。
 * - 开启态：
 *   1. 丢弃落在任一折叠 `from..to` 闭区间内的条目（区间内消息不渲染）；**没有轮号**的条目
 *      （sep/syserr/tool/delta/partial，以及 DTO 未带 round 的消息）无法归位 ⇒ **保守保留**
 *      （宁可不隐藏，也不隐藏错）。
 *   2. 每个 `to` 可用的折叠插**一条边界条目**，位置在该折叠「第一条 `round > to` 的条目之前」；
 *      若其后没有更靠后的条目 ⇒ 放末尾。边界条目**不是消息**（见 `ModelViewBoundary` 注释）。
 *
 * 纯函数：不读 store、不产 DOM；同一入参必得同一输出。
 */
export function buildModelViewEntries(
  entries: StreamEntry[],
  folds: FoldEntry[],
  enabled: boolean,
  sessionId: string | null,
): ModelViewItem[] {
  if (!enabled) return entries;

  // 1) 先滤掉区间内的条目，保留原始索引语义（下面按「原始索引」定位边界插入点）。
  const kept: StreamEntry[] = entries.filter((en) => !inAnyFold(entryRound(en), folds));

  // 2) 为每条折叠算出「插入点」= kept 里第一条 `round > to` 的下标；没有 ⇒ kept.length（末尾）。
  //    插入点相同的边界按 `to` 升序聚集（保证稳定顺序，且同点不互相打乱）。
  type Pending = { insertAt: number; boundary: ModelViewBoundary };
  const pending: Pending[] = folds
    .filter((f) => typeof f.to === 'number' && Number.isFinite(f.to))
    .sort((a, b) => (a.to as number) - (b.to as number))
    .map((fold, i) => {
      const to = fold.to as number;
      let insertAt = kept.length;
      for (let k = 0; k < kept.length; k += 1) {
        const r = entryRound(kept[k]);
        if (r !== null && r > to) {
          insertAt = k;
          break;
        }
      }
      const boundary: ModelViewBoundary = {
        kind: MODEL_VIEW_BOUNDARY_KIND,
        // id 只用 round/范围/序号兜底，保证稳定且互不相同；不占用消息 id/seq。
        id: `mvb:${i}:${fold.round ?? 'x'}:${fold.from ?? 'x'}-${fold.to ?? 'x'}`,
        fold,
        sessionId,
      };
      return { insertAt, boundary };
    });

  // 3) 按插入点分组，逐条吐 kept 并在到达插入点时先吐该点的边界条目。
  const byInsertAt = new Map<number, ModelViewBoundary[]>();
  for (const p of pending) {
    const list = byInsertAt.get(p.insertAt) ?? [];
    list.push(p.boundary);
    byInsertAt.set(p.insertAt, list);
  }

  const out: ModelViewItem[] = [];
  for (let k = 0; k <= kept.length; k += 1) {
    const here = byInsertAt.get(k);
    if (here) out.push(...here);
    if (k < kept.length) out.push(kept[k]);
  }
  return out;
}
