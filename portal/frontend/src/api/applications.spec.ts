// 应用书架归一化层的单测（PR #1377 评审 ⑤：fail-closed 分支零覆盖）。
//
// 这一层是前端对 `GET /api/applications` 的**唯一收口**（设计 §3.1 / §13 切片 3），它的价值全在
// 「不认识就不进架」那几条分支上——之前一条都没被钉住，于是「把未知 status 洗成 active」这种
// fail-open 改动能一路绿到真机。这里全是纯函数断言：不发请求、不挂 DOM（视图级判据在
// `views/ShelfView.spec.ts`，两层各钉各的）。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  APPLICATIONS_PATH,
  APPLICATION_KINDS,
  APPLICATION_STATUSES,
  fetchShelfApplications,
  groupByKind,
  isApplicationOwner,
  normalizeApplication,
  normalizeApplications,
  type ShelfApplication,
} from './applications';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** 一行最小可用的原始记录（其余键按需覆盖）；`status` 显式给，免得被「缺键」分支吃掉。 */
function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'app_play0000000000001',
    display_name: 'My 应用 Demo A',
    kind: 'playground',
    status: 'active',
    owner_user_id: 'u-mine',
    ...overrides,
  };
}

/** 取归一化结果，断言非 null 后返回（省掉每个用例一次 `if`）。 */
function one(raw: unknown): ShelfApplication {
  const app = normalizeApplication(raw);
  if (app === null) throw new Error(`归一化把这行剔掉了：${JSON.stringify(raw)}`);
  return app;
}

describe('① owner 判据：服务端没说 ⇒ 谁都进不去', () => {
  it('`owner_user_id` 缺键 ⇒ ownerId 空串，`isApplicationOwner` 为 false（哪怕当前用户也是空）', () => {
    const noKey = one({ id: 'app_x0000000000000001', kind: 'idea', status: 'active' });
    expect(noKey.ownerId).toBe('');
    expect(isApplicationOwner(noKey, 'u-mine')).toBe(false);
    expect(isApplicationOwner(noKey, '')).toBe(false);
    expect(isApplicationOwner(noKey, null)).toBe(false);
    expect(isApplicationOwner(noKey, undefined)).toBe(false);
  });

  it('`owner_user_id` 空串 / 全空白 / null ⇒ 同样算没说（不拿空串跟空串配上对）', () => {
    for (const value of ['', '   ', null, 42, { id: 'u-mine' }]) {
      const app = one(row({ owner_user_id: value }));
      expect(app.ownerId, JSON.stringify(value)).toBe('');
      expect(isApplicationOwner(app, ''), JSON.stringify(value)).toBe(false);
      expect(isApplicationOwner(app, 'u-mine'), JSON.stringify(value)).toBe(false);
    }
  });

  it('正向对照：ownerId 与当前用户一致才为 true；不一致为 false', () => {
    const app = one(row());
    expect(app.ownerId).toBe('u-mine');
    expect(isApplicationOwner(app, 'u-mine')).toBe(true);
    expect(isApplicationOwner(app, 'u-other')).toBe(false);
    expect(isApplicationOwner(app, null)).toBe(false);
  });
});

describe('② display_name 缺键 ⇒ 退化成 ID（不显示空串，也不编「未命名」）', () => {
  it('缺键 / 空串 / 全空白 ⇒ displayName === id', () => {
    for (const value of [undefined, '', '   ', null, 7]) {
      const app = one(row({ display_name: value }));
      expect(app.displayName, JSON.stringify(value)).toBe('app_play0000000000001');
    }
  });

  it('有值时原文照用（中文/大小写/空格都不动），camelCase 别名也认', () => {
    expect(one(row({ display_name: 'My 应用 Demo A' })).displayName).toBe('My 应用 Demo A');
    expect(one(row({ display_name: undefined, displayName: 'Camel Case B' })).displayName).toBe('Camel Case B');
  });
});

describe('③ 信封四种形状都收（后端切片 3 定稿前不许钉死一种）', () => {
  const rows = [row(), row({ id: 'app_idea0000000000002', kind: 'idea' })];

  it('`{applications}` / `{items}` / `{dirs}` / 裸数组 ⇒ 同样两条', () => {
    for (const body of [{ applications: rows }, { items: rows }, { dirs: rows }, rows]) {
      const list = normalizeApplications(body);
      expect(list.map((a) => a.id), JSON.stringify(body)).toEqual([
        'app_play0000000000001',
        'app_idea0000000000002',
      ]);
    }
  });

  it('不认识的东西 ⇒ 空列表（不抛）：null / 字符串 / 数字 / 信封里那条不是数组', () => {
    for (const body of [null, undefined, 'nope', 7, { applications: 'nope' }, { noRows: rows }, {}]) {
      expect(normalizeApplications(body), JSON.stringify(body)).toEqual([]);
    }
  });

  it('`fetchShelfApplications` 打的就是收口常量路径（GET，无参数）', async () => {
    const seen: string[] = [];
    stubFetch(seen, { applications: [row()] });
    expect((await fetchShelfApplications()).map((a) => a.id)).toEqual(['app_play0000000000001']);
    expect(seen).toEqual([`GET ${APPLICATIONS_PATH}`]);
  });
});

describe('④ status：未知值整行剔除，缺键才按 active', () => {
  it('键存在但不在三值表内 ⇒ 整行不进架（旧写法会被 `?? active` 洗成可进入）', () => {
    for (const value of ['paused', 'PAUSED', 'deleting', '', 'archived_by_admin', null, 0, true, 'active ']) {
      expect(normalizeApplication(row({ status: value })), JSON.stringify(value)).toBeNull();
    }
  });

  it('键缺席 ⇒ 按 active 收（旧后端还没这一列：「没说」=「没归档」，不是「初始化中」）', () => {
    const legacyRaw = { id: 'app_lega0000000000003', kind: 'project', owner_user_id: 'u-mine' };
    expect(Object.hasOwn(legacyRaw, 'status')).toBe(false); // 夹具自证：真的没这个键（不是值为 undefined）
    expect(one(legacyRaw).status).toBe('active');
  });

  it('`archived` 不进架（判据只此一处，视图不判）；另两个合法值照收', () => {
    expect(normalizeApplication(row({ status: 'archived' }))).toBeNull();
    expect(one(row({ status: 'initializing' })).status).toBe('initializing');
    expect(one(row({ status: 'active' })).status).toBe('active');
    // 三值表本身钉住：将来后端加值 ⇒ 这里红，逼前端表态（进架还是剔除）。
    expect(APPLICATION_STATUSES).toEqual(['initializing', 'active', 'archived']);
  });

  it('混合一批：未知 status 的那条单独消失，其余原样保持服务端顺序', () => {
    const list = normalizeApplications([
      row({ id: 'app_a0000000000000001' }),
      row({ id: 'app_b0000000000000002', status: 'paused' }),
      row({ id: 'app_c0000000000000003', status: 'initializing' }),
    ]);
    expect(list.map((a) => a.id)).toEqual(['app_a0000000000000001', 'app_c0000000000000003']);
  });
});

describe('⑤ 未知 kind 整行剔除 + 下限与永不抛', () => {
  it('kind 不在三值表（含缺键、原型名、大小写）⇒ null；表内三值照收', () => {
    for (const value of ['widget', '', 'Playground', 'constructor', '__proto__', null, 3, undefined]) {
      expect(normalizeApplication(row({ kind: value })), JSON.stringify(value)).toBeNull();
    }
    for (const kind of APPLICATION_KINDS) {
      expect(one(row({ kind })).kind).toBe(kind);
    }
  });

  it('id 缺键 / 空串 ⇒ null；非对象行（含数组）⇒ null，且不抛', () => {
    expect(normalizeApplication({ kind: 'idea', status: 'active' })).toBeNull();
    expect(normalizeApplication(row({ id: '  ' }))).toBeNull();
    for (const raw of [null, undefined, 'str', 7, [], [['id', 'x']]]) {
      expect(() => normalizeApplication(raw)).not.toThrow();
      expect(normalizeApplication(raw), JSON.stringify(raw)).toBeNull();
    }
  });

  it('仓库四键：三个 name 键任一存在才成段，缺段为 null；一个都没有 ⇒ 整段 null（面板不写「无仓库」）', () => {
    const withRepo = one(row({ kind: 'project', repo_host: 'git.test', repo_org: 'acme', repo_name: 'one', repo_branch: 'main' }));
    expect(withRepo.repo).toEqual({ host: 'git.test', org: 'acme', name: 'one', branch: 'main' });
    const partial = one(row({ kind: 'project', repo_name: 'only-name' }));
    expect(partial.repo).toEqual({ host: null, org: null, name: 'only-name', branch: null });
    expect(one(row({ kind: 'playground' })).repo).toBeNull();
  });

  it('`groupByKind`：固定组序、空组不出、组内保持服务端顺序', () => {
    const grouped = groupByKind(normalizeApplications([
      row({ id: 'app_p100000000000001', kind: 'project' }),
      row({ id: 'app_i100000000000001', kind: 'idea' }),
      row({ id: 'app_p200000000000002', kind: 'project' }),
    ]));
    expect(Object.keys(grouped)).toEqual(['playground', 'idea', 'project']);
    expect(grouped.playground).toEqual([]);
    expect(grouped.project.map((a) => a.id)).toEqual(['app_p100000000000001', 'app_p200000000000002']);
  });
});

describe('⑥ ownerName 取法（PR #1391 评审 S1：后端自此下发 owner_login/owner_display_name 两键）', () => {
  it('owner_display_name 优先；null/空串/空白 ⇒ 退 owner_login（dashboard 同口径，先收形再退化）', () => {
    expect(one(row({ owner_display_name: '爱丽丝', owner_login: 'alice' })).ownerName).toBe('爱丽丝');
    // 旧写法 `strOrNull(display ?? login)` 在这三格都会退成 null（空串不是 nullish，`??` 不跳），
    // 与 `api/dashboard.ts` 的 `strOrNull(a) ?? strOrNull(b)` 对不齐——这两格就是分叉点。
    expect(one(row({ owner_display_name: null, owner_login: 'alice' })).ownerName).toBe('alice');
    expect(one(row({ owner_display_name: '   ', owner_login: 'alice' })).ownerName).toBe('alice');
    expect(one(row({ owner_display_name: '', owner_login: 'alice' })).ownerName).toBe('alice');
  });

  it('两键都没说 ⇒ null（面板显 `—`，不编名字）；只有 login 也照用', () => {
    expect(one(row({})).ownerName).toBeNull();
    expect(one(row({ owner_login: 'bob' })).ownerName).toBe('bob');
    expect(one(row({ owner_login: '', owner_display_name: null })).ownerName).toBeNull();
  });
});

// ── 小工具：fetch 桩（照 `views/MarketView.spec.ts` 的口径，不发真请求）────────
function stubFetch(seen: string[], body: unknown): void {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push(`${(init?.method ?? 'GET').toUpperCase()} ${url}`);
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
}
