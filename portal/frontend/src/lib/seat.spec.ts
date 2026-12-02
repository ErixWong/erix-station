// feat-261202-01：`lib/seat.ts` 的单测——「有没有工位」的真值表（原 workbenchGate.spec 承接）。
//
// 「没工位」= `!fde_name`，与 `role` 无关；四类人 + 空串 fde_name + null user 全覆盖。
// 落点：没工位 ⇒ 管理台（`/admin`）；其余 ⇒ 工作台（`/`）。用户面对没工位的人走登出 + `/login`（在
// LoginView/router 里，不经本模块），故本模块只管「管理台面的落地判据」这一条纯函数。
import { describe, expect, it } from 'vitest';
import { ADMIN_CONSOLE_PATH } from './hostGate';
import { hasNoSeat, seatAwareLanding } from './seat';

type User = { role: string; fde_name: string | null };

const SEATED_FDE: User = { role: 'fde', fde_name: 'fde-alice' };
const SEATED_ADMIN: User = { role: 'admin', fde_name: 'fde-bob' };
const SEATLESS_ADMIN: User = { role: 'admin', fde_name: null };
const SEATLESS_FDE: User = { role: 'fde', fde_name: null };

describe('seat：hasNoSeat 真值表（与 role 无关，#648）', () => {
  it('① fde + 有 fde_name ⇒ 有工位（false）', () => {
    expect(hasNoSeat(SEATED_FDE)).toBe(false);
  });

  it('② admin + 有 fde_name ⇒ 有工位（false，#332 钉死：既管台又有工位照常进得来）', () => {
    expect(hasNoSeat(SEATED_ADMIN)).toBe(false);
  });

  it('③ admin + 无 fde_name ⇒ 没工位（true）', () => {
    expect(hasNoSeat(SEATLESS_ADMIN)).toBe(true);
  });

  it('④ fde + 无 fde_name ⇒ 没工位（true，#648：上工作台每趟 API 都错）', () => {
    expect(hasNoSeat(SEATLESS_FDE)).toBe(true);
  });

  it('空串 fde_name 也算没工位（真库里未开户账号可能是空串而非 null）', () => {
    expect(hasNoSeat({ role: 'admin', fde_name: '' })).toBe(true);
    expect(hasNoSeat({ role: 'fde', fde_name: '' })).toBe(true);
  });

  it('null / undefined（未登录）⇒ false（未登录归守卫的 /login 规则管）', () => {
    expect(hasNoSeat(null)).toBe(false);
    expect(hasNoSeat(undefined)).toBe(false);
  });
});

describe('seat：seatAwareLanding（管理台面的落地判据）', () => {
  it('有工位的 fde ⇒ 工作台 `/`', () => {
    expect(seatAwareLanding(SEATED_FDE)).toBe('/');
  });

  it('有工位的 admin ⇒ 工作台 `/`', () => {
    expect(seatAwareLanding(SEATED_ADMIN)).toBe('/');
  });

  it('没工位的 admin ⇒ 管理台 `/admin`', () => {
    expect(seatAwareLanding(SEATLESS_ADMIN)).toBe(ADMIN_CONSOLE_PATH);
    expect(seatAwareLanding(SEATLESS_ADMIN)).toBe('/admin');
  });

  it('没工位的 fde ⇒ 管理台 `/admin`', () => {
    expect(seatAwareLanding(SEATLESS_FDE)).toBe(ADMIN_CONSOLE_PATH);
  });

  it('空串 fde_name ⇒ 管理台 `/admin`', () => {
    expect(seatAwareLanding({ role: 'fde', fde_name: '' })).toBe(ADMIN_CONSOLE_PATH);
  });

  it('null user ⇒ 工作台 `/`（hasNoSeat 为 false）', () => {
    expect(seatAwareLanding(null)).toBe('/');
  });
});
