// 测试共用：**零副作用的评审暂存 fs 桩**（issue #1244 切片 7「评审只读副本」接线后，预检通过腿会
// 对宿主 fs 做一次 `publishReviewerReviewCopy`；假库单测不关心磁盘形状，只要发布必然成功且不碰真盘）。
// 真盘语义（mkdtemp + 排除/拒链/终态删除）在 `reviewer-staging.test.js` 用真 fs 钉，这里只保
// 「假库流程测试与宿主 fs/环境（loadConfig 是否可用、/docker 根是否存在）解耦」。
// 判据面：assertRealDirectory 只看 lstatSync（非链/是目录）+ realpathSync（与 resolve 全等）+
// realpath 在预期根内（词法路径天然满足）；发布面另用 statSync/mkdirSync/cpSync/renameSync/existsSync。
export function makeStagingNoopFs() {
  const notALinkDir = () => ({
    isSymbolicLink: () => false,
    isDirectory: () => true,
  });
  return {
    lstatSync: () => notALinkDir(),
    realpathSync: (p) => String(p),
    statSync: () => ({ mtimeMs: 0, size: 0 }),
    mkdirSync: () => undefined,
    cpSync: () => undefined,
    renameSync: () => undefined,
    existsSync: () => false, // 无旧拷贝 ⇒ 不走挪开-清理分支
    rmSync: () => undefined,
    rmdirSync: () => undefined,
    readdirSync: () => [],
    unlinkSync: () => undefined,
  };
}
