// #450 A2 / feat-261202-01：`lib/hostGate.ts` 的单测——纯函数，不需要 DOM/依赖注入。
//
// 本闸只管**管理台 host**：不在管理台 ⇒ allow；在管理台 ⇒ `/login`、`/change-password`、`/admin*` 留下，
// 其余**同 host** 改道 `/admin/users`。用户面对 `/admin*` 的处理（回 `/`）在 `router.spec.ts` 钉。
import { describe, expect, it } from 'vitest';
import {
  ADMIN_CONSOLE_PATH,
  ADMIN_USERS_PATH,
  CHANGE_PASSWORD_PATH,
  LOGIN_PATH,
  hostGateDecision,
  isAdminPath,
  isOnAdminHost,
  isOnUserHost,
  parseHostname,
  pathOf,
  type HostGateDecision,
  type HostGateInput,
} from './hostGate';
import { FORCE_PASSWORD_PATH } from './forcePasswordGuard';

const USER_BASE = 'http://station.fde.erix.vip:8090';
const USER_HTTPS = 'https://station.fde.erix.vip:8443';
const ADMIN_BASE = 'https://admin.fde.erix.vip:9443';
const ADMIN_ORIGIN = 'https://admin.fde.erix.vip:9443';
const ALLOW: HostGateDecision = { action: 'allow' };
const REWRITE: HostGateDecision = { action: 'rewrite', path: '/admin/users' };

function decide(toPath: string | null | undefined, currentOrigin: string | null | undefined): HostGateDecision {
  const input: HostGateInput = { currentOrigin, adminBaseUrl: ADMIN_BASE, toPath };
  return hostGateDecision(input);
}

// ---------------------------------------------------------------------------
// 跨模块常量一致性（真实风险，见 lib/hostGate.ts 顶部 ③）。
// ---------------------------------------------------------------------------
describe('#450 A2 跨模块常量一致性', () => {
  it('hostGate 的改密路径与 forcePasswordGuard 的同值（分叉 ⇒ 死环）', () => {
    expect(CHANGE_PASSWORD_PATH).toBe(FORCE_PASSWORD_PATH);
  });

  it('ADMIN_CONSOLE_PATH = `/admin`、ADMIN_USERS_PATH = `/admin/users`（改道目标）', () => {
    expect(ADMIN_CONSOLE_PATH).toBe('/admin');
    expect(ADMIN_USERS_PATH).toBe('/admin/users');
  });
});

describe('#450 A2 hostGate：拿不到信息 ⇒ 放行（跳错方向比不跳更糟）', () => {
  it('currentOrigin 缺失/不可解析 ⇒ allow', () => {
    expect(hostGateDecision({ currentOrigin: null, adminBaseUrl: ADMIN_BASE, toPath: '/admin/users' })).toEqual(ALLOW);
    expect(hostGateDecision({ currentOrigin: '', adminBaseUrl: ADMIN_BASE, toPath: '/admin/users' })).toEqual(ALLOW);
    expect(hostGateDecision({ currentOrigin: 'not-a-url', adminBaseUrl: ADMIN_BASE, toPath: '/' })).toEqual(ALLOW);
  });

  it('adminBaseUrl 缺失/不可解析 ⇒ allow', () => {
    expect(hostGateDecision({ currentOrigin: ADMIN_ORIGIN, adminBaseUrl: null, toPath: '/' })).toEqual(ALLOW);
    expect(hostGateDecision({ currentOrigin: ADMIN_ORIGIN, adminBaseUrl: '', toPath: '/' })).toEqual(ALLOW);
    expect(hostGateDecision({ currentOrigin: ADMIN_ORIGIN, adminBaseUrl: 'ftp://admin.fde.erix.vip', toPath: '/' })).toEqual(ALLOW);
  });

  it('toPath 缺失 / 不以 / 开头 ⇒ allow（脏输入不跳）', () => {
    expect(decide(null, ADMIN_ORIGIN)).toEqual(ALLOW);
    expect(decide(undefined, ADMIN_ORIGIN)).toEqual(ALLOW);
    expect(decide('admin/users', ADMIN_ORIGIN)).toEqual(ALLOW);
    expect(decide('https://x/#/admin', ADMIN_ORIGIN)).toEqual(ALLOW);
  });
});

describe('#450 A2 hostGate：isOnAdminHost 矩阵', () => {
  it('当前 origin 是管理台 host（含隐式/显式 443）⇒ true', () => {
    expect(isOnAdminHost('https://admin.fde.erix.vip:9443', ADMIN_BASE)).toBe(true);
    expect(isOnAdminHost('https://admin.fde.erix.vip', ADMIN_BASE)).toBe(true);
    expect(isOnAdminHost('https://admin.fde.erix.vip:443', ADMIN_BASE)).toBe(true);
  });

  it('当前 origin 是用户面 ⇒ false（同 hostname 不同端口也只比 hostname，用户面与 admin 域名不同）', () => {
    expect(isOnAdminHost(USER_BASE, ADMIN_BASE)).toBe(false);
    expect(isOnAdminHost(USER_HTTPS, ADMIN_BASE)).toBe(false);
    expect(isOnAdminHost('https://someone-else.example.com', ADMIN_BASE)).toBe(false);
  });

  it('任一侧缺失 ⇒ false', () => {
    expect(isOnAdminHost(null, ADMIN_BASE)).toBe(false);
    expect(isOnAdminHost(ADMIN_ORIGIN, null)).toBe(false);
    expect(isOnAdminHost(null, null)).toBe(false);
  });

  it('`parseHostname` 剥端口、规范化默认端口、不可解析 ⇒ null', () => {
    expect(parseHostname('https://admin.fde.erix.vip:9443')).toBe('admin.fde.erix.vip');
    expect(parseHostname('http://station.fde.erix.vip:8090')).toBe('station.fde.erix.vip');
    expect(parseHostname('https://station.fde.erix.vip')).toBe('station.fde.erix.vip');
    expect(parseHostname('https://admin.fde.erix.vip:443')).toBe('admin.fde.erix.vip');
    expect(parseHostname('')).toBeNull();
    expect(parseHostname('station.fde.erix.vip')).toBeNull(); // 缺协议
    expect(parseHostname('ftp://admin.fde.erix.vip')).toBeNull();
  });
});

describe('feat-261202-01：isOnUserHost 矩阵（用户面规则的正面证据）', () => {
  it('当前 origin 是用户面 host（http 8090 / https 8443 / 隐式端口）⇒ true（只比 hostname）', () => {
    expect(isOnUserHost(USER_BASE, USER_BASE)).toBe(true);
    expect(isOnUserHost(USER_HTTPS, USER_BASE)).toBe(true);
    expect(isOnUserHost('http://station.fde.erix.vip', USER_BASE)).toBe(true);
  });

  it('当前 origin 是管理台 host / 陌生 host ⇒ false', () => {
    expect(isOnUserHost(ADMIN_ORIGIN, USER_BASE)).toBe(false);
    expect(isOnUserHost('https://someone-else.example.com', USER_BASE)).toBe(false);
  });

  it('任一侧缺失或不可解析 ⇒ false（判不出就 fail-open，**不许**把「不是管理台」当成「就是用户面」）', () => {
    expect(isOnUserHost(null, USER_BASE)).toBe(false);
    expect(isOnUserHost(USER_BASE, null)).toBe(false);
    expect(isOnUserHost(USER_BASE, undefined)).toBe(false);
    expect(isOnUserHost(USER_BASE, 'station.fde.erix.vip')).toBe(false); // 缺协议
  });
});

describe('#450 A2 hostGate：不在管理台 host ⇒ 一律 allow（用户面的事本闸不管）', () => {
  it('用户面 `/admin*` ⇒ allow（回 `/` 是 router 的职责，不是本闸跨 host）', () => {
    expect(decide('/admin/users', USER_BASE)).toEqual(ALLOW);
    expect(decide('/admin', USER_BASE)).toEqual(ALLOW);
  });

  it('用户面 `/`、`/session/*`、`/login`、`/change-password` ⇒ allow', () => {
    expect(decide('/', USER_BASE)).toEqual(ALLOW);
    expect(decide('/session/abc', USER_BASE)).toEqual(ALLOW);
    expect(decide('/login', USER_BASE)).toEqual(ALLOW);
    expect(decide('/change-password', USER_BASE)).toEqual(ALLOW);
  });

  it('用户面 https:8443 + `/admin/users` ⇒ allow（8443 与 8090 同 hostname = 用户面，本闸不碰）', () => {
    expect(decide('/admin/users', USER_HTTPS)).toEqual(ALLOW);
    expect(decide('/admin', USER_HTTPS)).toEqual(ALLOW);
    expect(decide('/', USER_HTTPS)).toEqual(ALLOW);
  });

  it('陌生 hostname ⇒ allow（不替用户换地址）', () => {
    expect(decide('/admin/users', 'https://someone-else.example.com')).toEqual(ALLOW);
    expect(decide('/', 'https://someone-else.example.com')).toEqual(ALLOW);
  });
});

describe('#450 A2 hostGate：管理台 host 上就地改道', () => {
  it('`/admin/users` ⇒ allow', () => {
    expect(decide('/admin/users', ADMIN_ORIGIN)).toEqual(ALLOW);
  });

  it('`/`（工作台，管理台 host 上没有）⇒ 改道 /admin/users', () => {
    expect(decide('/', ADMIN_ORIGIN)).toEqual(REWRITE);
  });

  it('`/session/abc` ⇒ 改道', () => {
    expect(decide('/session/abc', ADMIN_ORIGIN)).toEqual(REWRITE);
  });

  it('`/login` ⇒ allow（管理台 host 也要登录）', () => {
    expect(decide('/login', ADMIN_ORIGIN)).toEqual(ALLOW);
  });

  it('`/change-password` ⇒ allow（受限会话的第一屏就是改密屏；漏判 ⇒ 改密后死环）', () => {
    expect(decide('/change-password', ADMIN_ORIGIN)).toEqual(ALLOW);
  });

  it('未知路径 `/nope` ⇒ 改道（管理台 host 只服务 `/login`、`/change-password`、`/admin*`）', () => {
    expect(decide('/nope', ADMIN_ORIGIN)).toEqual(REWRITE);
    expect(decide('/adminx', ADMIN_ORIGIN)).toEqual(REWRITE); // 前缀相似但不是管理路径
  });

  it('管理台 host 的另一种端口形态（隐式 443）同样判成管理台', () => {
    expect(decide('/', 'https://admin.fde.erix.vip')).toEqual(REWRITE);
    expect(decide('/', 'https://admin.fde.erix.vip:443')).toEqual(REWRITE);
    expect(decide('/admin/users', 'https://admin.fde.erix.vip')).toEqual(ALLOW);
  });
});

describe('#450 A2 hostGate：query 与 hash（真实教训：守卫传 fullPath 含 query）', () => {
  it('管理台 host + `/login?redirect=%2Fadmin%2Fusers` ⇒ allow（不剥 query 会漏判 → 改道 → 死环）', () => {
    expect(decide('/login?redirect=%2Fadmin%2Fusers', ADMIN_ORIGIN)).toEqual(ALLOW);
    expect(decide('/login', ADMIN_ORIGIN)).toEqual(ALLOW);
  });

  it('管理台 host + `/change-password?from=forced` ⇒ allow（同一条剥 query 口径）', () => {
    expect(decide(`${CHANGE_PASSWORD_PATH}?from=forced`, ADMIN_ORIGIN)).toEqual(ALLOW);
  });

  it('`isAdminPath` 剥 query：`/admin?x=1`、`/admin/users?page=2` 都算管理路径（管理台 host 上 allow）', () => {
    expect(isAdminPath('/admin?x=1')).toBe(true);
    expect(isAdminPath('/admin/users?page=2')).toBe(true);
    expect(isAdminPath('/adminx?x=1')).toBe(false);
    expect(decide('/admin/users?page=2', ADMIN_ORIGIN)).toEqual(ALLOW);
    expect(decide('/admin?x=1', ADMIN_ORIGIN)).toEqual(ALLOW);
  });

  it('管理台 host + 其它带 query 的路径 ⇒ 仍改道（剥 query 只影响命中判定，不放宽矩阵）', () => {
    expect(decide('/session/abc?x=1', ADMIN_ORIGIN)).toEqual(REWRITE);
    expect(decide('/?tab=1', ADMIN_ORIGIN)).toEqual(REWRITE);
  });

  it('`pathOf` 剥 `?` 与 `#`，取最先出现的那个', () => {
    expect(pathOf('/login')).toBe('/login');
    expect(pathOf('/login?a=1')).toBe('/login');
    expect(pathOf('/login#frag')).toBe('/login');
    expect(pathOf('/a?b=1#c')).toBe('/a');
  });

  it('管理台 host + `/login#frag` ⇒ allow（hash 也剥）', () => {
    expect(decide('/login#frag', ADMIN_ORIGIN)).toEqual(ALLOW);
  });

  it('LOGIN_PATH 与 router 未登录跳转目标同值（分叉 ⇒ 来回跳）', () => {
    expect(LOGIN_PATH).toBe('/login');
  });
});
