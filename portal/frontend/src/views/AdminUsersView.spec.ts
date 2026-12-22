// issue #1214 片 2b 的**管理台**判据：「二次验证」档已改名「登录认证方式」，语义从「二选一（OR）」
// 改成**合取（AND）——勾选的每一项都必须通过**：三个并列勾选（密码认证 / 验证码认证 / TOTP 认证）。
//
// 手法：本视图（1400+ 行、要桩一整套 admin 端点）没有行为级夹具，沿用本仓库既有的**源码级结构判据**
// （同 `LoginView.spec.ts` 的 `?raw` 用例）+ 直接断 locale 文案对象。
// 覆盖：① 三个原生勾选框各归各位（`password_login_enabled` 新入 diff）；
// ② 前提状态就地显示（未绑 TOTP / 无邮箱）；③ AND 口径文案写死（`email_code_alt` 与「任一通过」全部退场）；
// ④ 两档校验（空有效因素集 ⇒ 禁保存 + 红字；只勾密码 + 无第二因素 ⇒ 红字但允许保存）；
// ⑤ 手搓 switch 已退场。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import adminUsersViewSource from './AdminUsersView.vue?raw';
import AdminUsersView from './AdminUsersView.vue';
import { zhCN } from '../i18n/locales/zh-CN';
import { en } from '../i18n/locales/en';
// issue #800：下面新添的是真 mount + 请求桩的 DOM 断言（区别于本文件主体的源码级结构判据）。
import { enableAutoUnmount, flushPromises, mount } from '@vue/test-utils';
import { createPinia, setActivePinia } from 'pinia';
import { i18n, setLocale } from '../i18n';
import { useAdminStore, type AdminUser, type KeyUsageRow } from '../stores/admin';
import { SLOT_MODEL_TYPES } from '@shared/llm-slots';

/**
 * 「登录认证方式」那一档里三个勾选框所在的那一块（feat-261110-03 + #1214 片 2b）。
 * 勾选框刻意住在折叠块**外面**：否则「取消勾选」会把自己和保存按钮一起 v-if 掉 ⇒ 关掉无法提交。
 * 锚点取 `data-test="mfa-factors"`（整块），不用其中一个行锚：否则先排在前的两个勾选框会游出切片。
 */
const MFA_FACTORS_BLOCK = adminUsersViewSource.slice(
  adminUsersViewSource.indexOf('data-test="mfa-factors"'),
  adminUsersViewSource.indexOf('data-test="totp-settings-section"'),
);
/**
 * 邮件验证码设置那一块（从 section 开头到下一档「LLM」面板的开头）。
 * feat-261110-03：控制件从上一版自实现的「轨道 + 滑块」开关（`role="switch"`）回到原生勾选框
 * `<input type="checkbox" data-test=…>`（用户原话「用checkbox吧，两个checkbox就行」），
 * 但**仍在同一档、同一语义**，断言语义一条没删。
 * feat-261111-01：块内那个「保存邮件码设置」按钮（`data-test="save-mail-otp"`）已删 ⇒ 它不能再当
 * 结束锚点（锚点被删时 `indexOf` 返回 -1，`slice(start, -1)` 会**静默变形而不报错** = 假绿风险）。
 * 改钉仍然存在的下一档开头 `id="edit-panel-llm"`（邮件码块是「二次验证」那一档的最后一块，下一块就是 LLM 面板）：
 * 起点锚点失配 ⇒ 切片为空，下面第一条 `not.toBe('')` 当场红；终点锚点失配 ⇒ 切片不空而是默默胖到文件末尾，
 * 靠下面两条 `not.toContain` 拦（已实测：把锚点改名，那两条就红）。
 */
const MAIL_OTP_BLOCK = adminUsersViewSource.slice(
  adminUsersViewSource.indexOf('data-test="mail-otp-section"'),
  adminUsersViewSource.indexOf('id="edit-panel-llm"'),
);
/** 邮件码勾选框本体那一个标签（`[^>]*` 而不是 `[\s\S]*?`：否则会从 TOTP 那个 input 一路贴过来，
 * 把两个标签的 `:disabled` 当成一个读）。 */
const MAIL_CHECKBOX_TAG = MFA_FACTORS_BLOCK.match(/<input[^>]*data-test="mail-otp-enabled"[^>]*>/)?.[0] ?? '';
const TOTP_CHECKBOX_TAG = MFA_FACTORS_BLOCK.match(/<input[^>]*data-test="mfa-totp-checkbox"[^>]*>/)?.[0] ?? '';
const PASSWORD_CHECKBOX_TAG = MFA_FACTORS_BLOCK.match(/<input[^>]*data-test="password-login-checkbox"[^>]*>/)?.[0] ?? '';

/** issue #1213 第一片：用户列表是分页端点（`/api/admin/users?q=&page=&page_size=`）——
 * 桩按「路径 + 可能带 query」匹配；User 单条的 PATCH 路径（`/u-alice`）不会误命中。 */
function matchesUsersList(url: string): boolean {
  return url === '/api/admin/users' || url.startsWith('/api/admin/users?');
}

describe('#1214 片 2b 管理台：「登录认证方式」三个勾选（密码 / 验证码 / TOTP）', () => {
  it('开关本体没有被置灰（TOTP 账号也能真打开它）', () => {
    expect(MAIL_OTP_BLOCK, '找不到邮件验证码设置那一块').not.toBe('');
    // 但「非空」不够：结束锚点失配时 `indexOf` 返回 -1，`slice(start, -1)` **不报错也不切空**，而是切到
    // 「文件末尾前一字符」⇒ 切片悄悄变胖（实测从 ~1.3KB 胖到整份文件）而下面的 toContain 照绿。
    // 所以还得钉「没越界」：下一档（LLM 面板）的东西一律不得出现在这一块里。
    // （这条本身也有牙：把 `id="edit-panel-llm"` 改名跑一下，这里就红。）
    expect(MAIL_OTP_BLOCK, '结束锚点失效：切片已越界到下一档').not.toContain('id="edit-panel-llm"');
    expect(MAIL_OTP_BLOCK, '结束锚点失效：切片里出现了 LLM 面板本体').not.toContain('UserLlmPane');
    expect(MAIL_CHECKBOX_TAG, '找不到邮件码勾选框本体').not.toBe('');
    expect(MAIL_CHECKBOX_TAG, 'test id 必须还在开关上（旧用例的选择器靠它）').toContain('data-test="mail-otp-enabled"');
    expect(MAIL_CHECKBOX_TAG, '必须是原生勾选框').toContain('type="checkbox"');
    // 旧的「死开关」形态 = 因 `totp_enabled` 而置灰。勾选框仍可以因「请求在途」禁用，
    // 所以断言从「一个 :disabled 也不能有」改成「:disabled 的取值里不得出现 TOTP」——语义更窄且不失原意。
    const disabledBinding = MAIL_CHECKBOX_TAG.match(/:disabled="([^"]*)"/)?.[1] ?? '';
    expect(disabledBinding, '禁用不得因 TOTP 而起（置灰 = 死开关的旧形态）').not.toMatch(/totp/i);
    // feat-261111-01：在途闸从旧的 `mailOtpBusy`（块内那个单独保存按钮专用）换成共用保存动作的 `mfaBusy`。
    expect(disabledBinding, '禁用必须包含在途闸').toContain('mfaBusy');
    // #1214 片 2b：另加一道前提闸 —— 没邮箱时这一项根本走不通（服务端会 400），与「未绑 TOTP」同形。
    expect(disabledBinding, '无邮箱 ⇒ 这一位禁用（前提状态就地显示）').toContain('editUser.email');
  });

  it('未绑定 TOTP ⇒ 那一位的勾选框禁用并说「未绑定」（而不是让人勾一个走不通的因素）', () => {
    expect(TOTP_CHECKBOX_TAG, '找不到 TOTP 勾选框本体').not.toBe('');
    expect(TOTP_CHECKBOX_TAG.match(/:disabled="([^"]*)"/)?.[1] ?? '',
      '禁用必须来自「有没有绑密钥」').toContain('editUser.totp_enabled');
    expect(TOTP_CHECKBOX_TAG, '勾的值必须是 totp_login_enabled（不是 totp_enabled）')
      .toContain('v-model="editForm.totp_login_enabled"');
    expect(MFA_FACTORS_BLOCK, '「未绑定」文案必须挂在同一行')
      .toContain("t('admin.fde.totpNotEnrolled')");
    expect(MFA_FACTORS_BLOCK, '绑定按钮必须在这一行上（未绑定时它是唯一出口，不新造按钮）')
      .toMatch(/v-if="!editUser\.totp_enabled"[\s\S]*?data-test="confirm-totp-enroll"/);
  });

  it('勾选框取代了自实现的 switch：整视不得再有 role="switch" / aria-checked 的手搓开关', () => {
    expect(adminUsersViewSource, '本视图不得再出现自实现的 switch').not.toContain('role="switch"');
    expect(adminUsersViewSource, '本视图不得再有手搓 switch 的 aria-checked').not.toMatch(/<button[\s\S]*?aria-checked/);
    // #1214 片 2b：这一档现在是三个勾选框（密码认证 / 验证码认证 / TOTP 认证）。
    expect(MFA_FACTORS_BLOCK.match(/type="checkbox"/g), '三个勾选框都得是原生 checkbox').toHaveLength(3);
  });

  it('三个勾选各就各位：v-model 分则三个字段，密码认证是新入的一个', () => {
    expect(PASSWORD_CHECKBOX_TAG, '找不到密码认证勾选框本体').not.toBe('');
    expect(PASSWORD_CHECKBOX_TAG, '必须是原生勾选框').toContain('type="checkbox"');
    expect(PASSWORD_CHECKBOX_TAG, '勾的值必须是 password_login_enabled')
      .toContain('v-model="editForm.password_login_enabled"');
    // 三位的 v-model 一字不差（不能把一个字段接到另一个人身上）。
    expect(MAIL_CHECKBOX_TAG).toContain('v-model="editForm.mail_otp_enabled"');
    expect(TOTP_CHECKBOX_TAG).toContain('v-model="editForm.totp_login_enabled"');
    // 顺序：密码 / 验证码 / TOTP（与工单口径一致）。
    const order = ['password-login-row', 'mfa-mail-otp-row', 'mfa-totp-row']
      .map((mark) => MFA_FACTORS_BLOCK.indexOf(`data-test="${mark}"`));
    expect(order.every((i) => i >= 0), '三个勾选行必须都在 mfa-factors 块里').toBe(true);
    expect(order, '顺序：密码认证 / 验证码认证 / TOTP 认证').toEqual([...order].sort((a, b) => a - b));
  });

  it('无邮箱 / 未绑定：前提状态就地显示（不让人勾一个走不通的因素）', () => {
    expect(MFA_FACTORS_BLOCK, '邮箱码行必须带邮箱前提状态').toContain('data-test="mail-otp-email-state"');
    expect(MFA_FACTORS_BLOCK, '无邮箱文案挂在同一行')
      .toContain("t('admin.fde.mailOtpNeedsEmail')");
    expect(MFA_FACTORS_BLOCK, '有邮箱时显示发到哪个地址')
      .toContain("t('admin.fde.mailOtpCurrentEmail', { email: editUser.email })");
    expect(MFA_FACTORS_BLOCK, '未绑定文案挂在 TOTP 那一行')
      .toContain("t('admin.fde.totpNotEnrolled')");
  });

  it('AND 口径写死：模板里有一句「勾选的每一项都必须通过」，且没有「任一通过」的旧口径', () => {
    expect(MFA_FACTORS_BLOCK, 'AND 口径句必须渲染在勾选框行里')
      .toContain("t('admin.fde.loginMethodsAndNote')");
    expect(MFA_FACTORS_BLOCK).toContain('data-test="login-methods-and"');
    // 旧的 OR 口径不得再出现在模板里（包括注释）。
    expect(adminUsersViewSource).not.toContain('任一通过');
    expect(adminUsersViewSource).not.toContain('email_code_alt');
    expect(adminUsersViewSource).not.toContain('替代方式');
  });

  it('标签与说明按 `totp_enabled` 分叉（合取模型下两项都要过）', () => {
    expect(MAIL_OTP_BLOCK).toContain(
      "{{ editUser.totp_enabled ? t('admin.fde.mailOtpEnabledLabelAlt') : t('admin.fde.mailOtpEnabledLabel') }}",
    );
    expect(MAIL_OTP_BLOCK).toContain(
      "{{ editUser.totp_enabled ? t('admin.fde.mailOtpAltHint') : t('admin.fde.mailOtpEnabledHint') }}",
    );
    // 旧的死开关提示行必须退场（否则「替代方式」和「本开关不影响」同屏互相打脸）。
    expect(adminUsersViewSource).not.toContain('mailOtpHiddenByTotp');
  });

  it('文案成对且口径正确：zh/en 都是 AND（勾选的每一项都必须通过），`email_code_alt` 已退场', () => {
    const zhFde = zhCN.admin.fde as unknown as Record<string, string>;
    const enFde = en.admin.fde as unknown as Record<string, string>;

    // 写死的那一句 AND 口径（zh/en 逐字成对）。
    expect(zhFde.loginMethodsAndNote).toBe('勾选的每一项都必须通过。');
    expect(enFde.loginMethodsAndNote).toBe('Every ticked option must pass.');
    // 空有效因素集的红字（zh/en 都有、都不是裸 key）。
    for (const [locale, bag] of [['zh-CN', zhFde], ['en', enFde]] as const) {
      expect(bag.loginMethodsNoUsableFactor, `${locale} 缺 loginMethodsNoUsableFactor`).toBeTruthy();
      expect(bag.loginMethodsNoUsableFactor, `${locale} 不得漏翻译`)
        .not.toMatch(/admin\.fde\.|loginMethodsNoUsableFactor/);
      expect(bag.loginMethodsNoUsableFactor, `${locale} 必须说清三个方式都没得用`)
        .toMatch(/密码|password/i);
    }

    // TOTP 账号的校验文案：改成 AND（不再「替代方式」、不再点名 `email_code_alt`）。
    expect(zhFde.mailOtpEnabledLabelAlt).toContain('都要通过');
    expect(zhFde.mailOtpAltHint).toContain('两项都通过');
    expect(enFde.mailOtpEnabledLabelAlt).toContain('both must pass');
    expect(enFde.mailOtpAltHint).toContain('must pass both');
    for (const [locale, bag] of [['zh-CN', zhFde], ['en', enFde]] as const) {
      for (const key of ['mailOtpEnabledLabelAlt', 'mailOtpAltHint', 'mailOtpHint', 'mailOtpEnabledHint']) {
        expect(bag[key], `${locale}.${key} 不得再写 email_code_alt`).not.toContain('email_code_alt');
        expect(bag[key], `${locale}.${key} 不得再写「二选一/替代」`).not.toMatch(/替代|alternative|either/i);
      }
    }

    // 非 TOTP 用户的文案（口径从「关闭时只用口令」改成「未勾选则不要求」）。
    expect(zhFde.mailOtpEnabledLabel).toBe('登录时要求邮箱验证码');
    expect(enFde.mailOtpEnabledLabel).toBe('Require an emailed code at sign-in');
    expect(zhFde.mailOtpEnabledHint).toContain('未勾选');
    expect(enFde.mailOtpEnabledHint).toContain('unticked');
    // 「此项不生效」这一句不得回流。
    expect(zhFde.mailOtpEnabledHint).not.toContain('不生效');
    expect(enFde.mailOtpEnabledHint).not.toMatch(/ignore|no effect/);
    // 死开关时代的键彻底删掉（zh/en 同步删，localeParity 兜另一半）。
    expect(zhFde.mailOtpHiddenByTotp).toBeUndefined();
    expect(enFde.mailOtpHiddenByTotp).toBeUndefined();
  });

  // 工单 feat-261110-03 §2.7：键集对齐由 localeParity 兜，这里额外钉「警告文案真的两边都写了、
  // 且说的确实是“只勾了密码认证、没有第二因素”」（否则红字会变成未翻译的键名）。
  it('zh/en 都有 mailOtpSwitchWarning，且口径是「只勾了密码认证（无第二因素）」', () => {
    const zhFde = zhCN.admin.fde as unknown as Record<string, string>;
    const enFde = en.admin.fde as unknown as Record<string, string>;
    for (const [locale, bag] of [['zh-CN', zhFde], ['en', enFde]] as const) {
      expect(bag.mailOtpSwitchWarning, `${locale} 缺 mailOtpSwitchWarning`).toBeTruthy();
      expect(bag.mailOtpSwitchWarning, `${locale} 空串`).not.toBe('');
      expect(bag.mailOtpSwitchWarning, `${locale} 不得漏翻译（界面会把键名直接打出来）`)
        .not.toMatch(/admin\.fde\.|mailOtpSwitchWarning/);
      expect(bag.mailOtpSwitchWarning, `${locale} 必须说清没有第二因素`).toMatch(/口令|password/i);
      expect(bag.mailOtpSwitchWarning, `${locale} 必须说清没有第二因素`).toMatch(/第二因素|second factor/i);
      // 新增键必须成对（删一边、加一边会被 localeParity 抓，但漏两个都漏情能跟过那里）。
      for (const key of ['totpLoginEnabledLabel', 'totpEnrolledState', 'totpNotEnrolled',
        'saveMfaSettings', 'mfaSettingsSaved', 'mailOtpCheckboxLabel']) {
        expect(bag[key], `${locale} 缺 admin.fde.${key}`).toBeTruthy();
      }
    }
    expect(zhFde.totpNotEnrolled).toBe('未绑定');
    expect(enFde.totpNotEnrolled).toBe('Not enrolled');
    // #1214 片 2b：三个勾选框的标签统一成「XX 认证」（密码认证 / 验证码认证 / TOTP 认证）。
    expect(zhFde.totpLoginEnabledLabel).toBe('TOTP 认证');
    expect(zhFde.mailOtpCheckboxLabel).toBe('验证码认证');
    expect(zhFde.passwordLoginEnabledLabel).toBe('密码认证');
    expect(enFde.passwordLoginEnabledLabel).toBe('Password');
    // 上一版为手搓 switch 加的左右档位文案已退场（控件形态变了，留着就是孤儿键）。
    expect(zhFde.mailOtpSwitchOff).toBeUndefined();
    expect(enFde.mailOtpSwitchOff).toBeUndefined();
    expect(zhFde.mailOtpSwitchOn).toBeUndefined();
    expect(enFde.mailOtpSwitchOn).toBeUndefined();
  });

  it('tab 改名：「登录认证方式」（zh/en 成对），不再是「二次验证」', () => {
    const zhFde = zhCN.admin.fde as unknown as Record<string, string>;
    const enFde = en.admin.fde as unknown as Record<string, string>;
    expect(zhFde.editTabMfa).toBe('登录认证方式');
    expect(enFde.editTabMfa).toBe('Sign-in methods');
    // 本档里的标题/按钮/反馈同口径（不得一边叫「登录认证方式」一边叫「二次验证设置」）。
    expect(zhFde.saveMfaSettings).toBe('保存登录认证方式');
    expect(zhFde.mfaSettingsSaved).toBe('登录认证方式已保存。');
    expect(enFde.saveMfaSettings).toBe('Save sign-in methods');
    expect(enFde.mfaSettingsSaved).toBe('Sign-in methods saved.');
    // 本视图的模板拿的确实是这个键。
    expect(adminUsersViewSource).toContain("t('admin.fde.editTabMfa')");
    expect(adminUsersViewSource).toContain("t('admin.fde.saveMfaSettings')");
  });

  it('diff 与回填：`password_login_enabled` 进了 mfaChanges（改哪一位只发哪一位）', () => {
    // 回填：初值与打开编辑面板时都按 `=== true` 读 DTO（缺键落在「未勾」侧，同 totp_login_enabled）。
    expect(adminUsersViewSource).toContain('editForm.password_login_enabled = user.password_login_enabled === true;');
    // 两个 diff 位（打开面板时回填 + 保存成功后回填）。
    expect(adminUsersViewSource.match(/editForm\.password_login_enabled = /g) ?? []).toHaveLength(2);
    // diff：只带相对服务端当前值真变了的那几位。
    expect(adminUsersViewSource).toMatch(
      /if \(editForm\.password_login_enabled !== \(user\.password_login_enabled === true\)\) \{\n\s+changes\.password_login_enabled = editForm\.password_login_enabled;/,
    );
    // 三个字段一个不能少（否则「开了却不发」或「没开却发了」）。
    for (const field of ['password_login_enabled', 'totp_login_enabled', 'mail_otp_enabled']) {
      expect(adminUsersViewSource).toContain(`changes.${field} = editForm.${field};`);
    }
  });

  it('两档校验：空有效因素集 ⇒ 禁保存 + 红字；只勾密码 + 无第二因素 ⇒ 红字但允许保存', () => {
    // 「可用第二因素」与后端「有效因素集合」同口径：邮箱码要**有邮箱**、TOTP 要**已绑密钥**。
    expect(adminUsersViewSource).toMatch(
      /const mfaHasSecondFactor = computed\(\(\) =>\n\s+\(editForm\.mail_otp_enabled === true && Boolean\(editUser\.value\?\.email\)\)/,
    );
    expect(adminUsersViewSource).toMatch(
      /const mfaPasswordEnabled = computed\(\(\) => editForm\.password_login_enabled === true\);/,
    );
    expect(adminUsersViewSource)
      .toContain('const mfaNoUsableFactor = computed(() => !mfaPasswordEnabled.value && !mfaHasSecondFactor.value);');
    // 两档红字是两个独立的 data-test：前者**禁保存**，后者是现状警告（允许保存）。
    expect(adminUsersViewSource).toContain('v-if="mfaNoUsableFactor"');
    expect(adminUsersViewSource).toContain('data-test="mfa-no-usable-factor"');
    expect(adminUsersViewSource).toContain('v-else-if="mfaPasswordEnabled && !mfaHasSecondFactor"');
    expect(adminUsersViewSource).toContain('data-test="mfa-no-factor"');
    // 保存按钮的 :disabled 必须包含空因素集那一位（只禁用不报错 = 管理员不知道为什么点不了）。
    const saveTag = adminUsersViewSource.match(/<button[^>]*data-test="save-mfa-settings"[^>]*>/)?.[0] ?? '';
    expect(saveTag, '找不到保存按钮本体').not.toBe('');
    const saveDisabled = saveTag.match(/:disabled="([^"]*)"/)?.[1] ?? '';
    expect(saveDisabled, '空有效因素集必须禁用保存').toContain('mfaNoUsableFactor');
    // 既有那道「开邮箱码但没邮箱 ⇒ 禁保存」必须保留。
    expect(saveDisabled, 'mfaMailNeedsEmail 必须保留').toContain('mfaMailNeedsEmail');
    expect(adminUsersViewSource).toContain('mfaMailNeedsEmail');
    // 后端会 400：前端只做禁用 + 红字（不拿服务端当唯一防线），保存函数里也有一道闸。
    expect(adminUsersViewSource).toMatch(/if \(mfaNoUsableFactor\.value\) \{[\s\S]*?loginMethodsNoUsableFactor/);
  });
});

// issue #497（工单 feat-261112-01，迁移 0031）：用户列表第 8 格从「最近登录」换成「最后活动 + 登录于 …」两行。
// 沿用本文件的**源码级结构判据**手法（DOM 断言在 `AdminView.spec.ts`，那边是真 mount）。
// 这里钉的是「形状不许漂」：列数、两行结构、副行的 v-if、无硬编码中文、空值措辞分开。
describe('issue #497：第 8 格的两行结构（列数不变、无硬编码中文、两个「从未」分开）', () => {
  const CJK = /[\u4e00-\u9fff]/;
  /** 活动格本体：主行锚点开头 → 最近的一个 `</td>`（锚点失配 ⇒ 切片为空，第一条断言当场红）。 */
  const activityCell = (() => {
    const start = adminUsersViewSource.indexOf('data-test="user-activity-main"');
    if (start === -1) return '';
    const end = adminUsersViewSource.indexOf('</td>', start);
    return end === -1 ? adminUsersViewSource.slice(start) : adminUsersViewSource.slice(start, end);
  })();
  /** 表头那一格（第 8 个 `<th scope="col">`）。 */
  const headerCells = [...adminUsersViewSource.matchAll(/<th scope="col"[^>]*>([\s\S]*?)<\/th>/g)].map((m) => m[1]);
  /**
   * 剥掉**注释**（HTML 注释、块注释、整行 `//` 注释），只留会真的渲染/执行的部分。
   * 中文注释是给人读的，不算硬编码；但整行注释以外的中文（模板文本、字符串字面量）算。
   */
  const noComments = (text: string) => text
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/[^\n]*$/gm, '');

  it('列数与列宽：11 个 col / 11 个 th（#800 加周期/用量、#828 加默认语言；默认语言在下标 3，周期/用量顺延到 8、活动到 9）', () => {
    expect(adminUsersViewSource.match(/<col /g) ?? [], 'colgroup 列数').toHaveLength(11);
    expect(adminUsersViewSource.match(/<th scope="col"/g) ?? [], '表头列数').toHaveLength(11);
    // #828：默认语言插在 colRole(2) 之后 ⇒ 下标 3；#800 的周期/用量因此从 7 顺延到 8，活动到 9。
    expect(headerCells[3] ?? '').toContain("t('admin.fde.colDefaultLanguage')");
    expect(headerCells[8] ?? '').toContain("t('admin.fde.colPeriodUsage')");
    expect(headerCells[9] ?? '').toContain("t('admin.fde.lastActivity')");
    expect(adminUsersViewSource, '旧表头键必须退场（没换语义 = 这格还在说登录）')
      .not.toMatch(/<th[^>]*>\{\{ t\('admin\.fde\.lastLogin'\) \}\}<\/th>/);
  });

  it('两行结构：主行 = 活动，副行小字 = 登录于 …，且副行在从未登录时整行不渲染', () => {
    expect(activityCell, '找不到活动格（锚点 data-test="user-activity-main" 被改名了？）').not.toBe('');
    expect(activityCell).toContain("formatLastActivity(user.last_activity_at)");
    expect(activityCell).toContain('data-test="user-login-sub"');
    // 副行必须是**小字**（「副行」是设计判据）且带 v-if —— 没有 v-if 就会渲染出「登录于 从未登录」这种病句
    const subTag = /<span[^>]*data-test="user-login-sub"[^>]*>/.exec(activityCell)?.[0] ?? '';
    expect(subTag, '找不到副行的 span 标签本体').not.toBe('');
    expect(subTag).toMatch(/text-xs/);
    expect(subTag).toMatch(/v-if="user\.last_login_at"/);
    // M5 回归锚（真机 e2e 抓到的）：**两行都必须带 `:title`**。旧版是整格 `<td :title>`，
    // 两行化后主行自己带了、副行漏了 ⇒ 被列宽截断的那一行 hover 不出全文，既有能力丢了。
    // 注意切片的起点：`activityCell` 是从主行的 `data-test` **那一刻**开始切的，`<span` 在切片之前，
    // 所以主行的标签本体要去整份源码里取（这个 data-test 全文件唯一）。
    const mainTag = /<span[^>]*data-test="user-activity-main"[^>]*>/.exec(adminUsersViewSource)?.[0] ?? '';
    expect(mainTag, '找不到主行的 span 标签本体').not.toBe('');
    expect(mainTag).toMatch(/:title="formatLastActivity\(user\.last_activity_at\)"/);
    expect(subTag).toMatch(/:title="t\('admin\.fde\.loginAt', \{ time: formatLastLogin\(user\.last_login_at\) \}\)"/);
    // 副行的 title 与显示文本必须是**同一个模板调用**（两处各写一遍同一句），
    // 只有一个来源时它们迟早会漂（title 说一个时刻、显示另一个时刻）。
    const subRest = activityCell.slice(activityCell.indexOf('data-test="user-login-sub"'));
    expect(subRest.match(/t\('admin\.fde\.loginAt'/g) ?? [], '副行的 title 与文本必须同形两处')
      .toHaveLength(2);
    // 副行取的是 last_login_at（另一条时间线），主行取的是 last_activity_at —— 两行不许读同一个值
    expect(activityCell).toContain('formatLastLogin(user.last_login_at)');
    expect(activityCell.match(/last_activity_at/g) ?? [], '主行必须读 last_activity_at').not.toHaveLength(0);
  });

  it('那一格没有硬编码中文（文案全部走 t()；注释里的中文不算）', () => {
    const rendered = noComments(activityCell);
    expect(rendered, `活动格里出现硬编码文案：${rendered}`).not.toMatch(CJK);
    // 组件任何地方都不许把这四个词当**文案**写死（写在注释里不算，见 noComments）。
    // 只查模板文本与字符串字面量：先剥注释，再要求四个词一个都不出现。
    for (const word of ['从未活动', '从未登录', '最后活动', '登录于']) {
      expect(noComments(adminUsersViewSource), `组件里不许硬编码「${word}」`)
        .not.toContain(word);
    }
  });

  it('空值措辞两个词分开，且都不许写成「今天」/空串；副行是带占位的模板', () => {
    const zhFde = zhCN.admin.fde as unknown as Record<string, string>;
    const enFde = en.admin.fde as unknown as Record<string, string>;
    // 成对存在（漏一边 localeParity 也会抓，这里点名是为了失败信息可操作）
    for (const [locale, bag] of [['zh-CN', zhFde], ['en', enFde]] as const) {
      for (const key of ['lastActivity', 'neverActive', 'loginAt']) {
        expect(bag[key], `${locale} 缺 admin.fde.${key}`).toBeTruthy();
        expect(bag[key], `${locale} admin.fde.${key} 不许空串`).not.toBe('');
        expect(bag[key], `${locale} admin.fde.${key} 不许漏翻译（界面会打键名）`)
          .not.toMatch(/admin\.fde\./);
      }
      // 红线：空值承诺。活动/登录的「从未」文案都不许带「今天/昨天/today/now」这种相对时间口气
      expect(bag.neverActive, `${locale} neverActive 不许承诺相对时间`).not.toMatch(/今天|昨天|现在|today|yesterday|now/i);
      expect(bag.neverLoggedIn, `${locale} neverLoggedIn 同上`).not.toMatch(/今天|昨天|现在|today|yesterday|now/i);
      // 副行必须是「登录于 {time}」这种占位模板：没有 {time} 就说明时间被丢了（或写死在组件里）
      expect(bag.loginAt, `${locale} loginAt 必须带 {time} 占位`).toContain('{time}');
    }
    // 两个「从未」必须是两个不同的词（同一个词 = 界面上分不开「没说过话」和「没进过门」）
    expect(zhCN.admin.fde.neverActive).toBe('从未活动');
    expect(zhCN.admin.fde.neverLoggedIn).toBe('从未登录');
    expect(zhCN.admin.fde.neverActive).not.toBe(zhCN.admin.fde.neverLoggedIn);
    expect(en.admin.fde.neverActive).toBe('Never active');
    expect(en.admin.fde.neverActive).not.toBe(en.admin.fde.neverLoggedIn);
    expect(en.admin.fde.lastActivity).toBe('Last activity');
    expect(en.admin.fde.lastActivity).not.toBe(zhCN.admin.fde.lastActivity);
  });

  it('格式化函数按语义分层：空值措辞各管各的（活动那一格不许回落到「从未登录」）', () => {
    const src = adminUsersViewSource;
    const activityFn = /function formatLastActivity[\s\S]*?\n\}/.exec(src)?.[0] ?? '';
    const loginFn = /function formatLastLogin[\s\S]*?\n\}/.exec(src)?.[0] ?? '';
    expect(activityFn, 'formatLastActivity 退场了？').not.toBe('');
    expect(activityFn).toContain("t('admin.fde.neverActive')");
    expect(activityFn, '活动那一格不许说「从未登录」').not.toContain('neverLoggedIn');
    expect(loginFn).toContain("t('admin.fde.neverLoggedIn')");
    expect(loginFn).not.toContain('neverActive');
    // 不解析出合法时间戳时原样回显（旧行为）——不许发明「今天」这类兜底
    expect(/function formatMoment[\s\S]*?Number\.isNaN\(timestamp\) \? value/.test(src),
      '时间点格式化必须原样回显不可解析的值，而不是造一个兜底词').toBe(true);
  });
});

// ── issue #800：真 mount + 请求桩，断言「周期 / 用量」列的渲染（不用 w.emitted）───────────
describe('AdminUsersView「周期 / 用量」列（mount + fetch 桩，issue #800）', () => {
  enableAutoUnmount(afterEach);
  beforeEach(() => { setActivePinia(createPinia()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const mkUser = (login: string, fde: string | null): AdminUser => ({
    id: `u-${login}`, login, display_name: login, email: null, mail_otp_enabled: false,
    totp_login_enabled: true, file_upload_enabled: false,
    role: 'fde', fde_name: fde, status: 'active', totp_enabled: false,
    last_login_at: null, last_activity_at: null, onboarding: null, offboarding: null,
  } as unknown as AdminUser);

  const mkRow = (fde: string, over: Partial<KeyUsageRow>): KeyUsageRow => ({
    fde_name: fde, budget_usd: null, budget_period: null, max_budget: null, budget_duration: null,
    budget_reset_at: null, spend: null, remaining: null, spend_scope: null, ...over,
  });

  async function mountView(users: AdminUser[], keyUsage: { rows: KeyUsageRow[] } | null) {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // issue #1213 第一片：用户列表现在是服务端分页的（GET /api/admin/users?q=&page=&page_size=）
      // ⇒ 桩按「路径前缀」匹配（含 query），不再用逐字等于。
      if (matchesUsersList(url)) return json(200, { items: users });
      if (url === '/api/admin/llm/key-usage') {
        return keyUsage
          ? json(200, keyUsage)
          : json(502, { error: { code: 'llm_gateway_error', message: '网关不可达', retryable: true } });
      }
      return json(200, { items: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    return w;
  }

  it('① spend_scope=period：1mo 渲染「月」+ 金额、1d 渲染「日」', async () => {
    const w = await mountView(
      [mkUser('alice', 'alpha'), mkUser('carol', 'charlie')],
      { rows: [
        mkRow('alpha', { budget_period: '1mo', max_budget: 10, budget_duration: '1mo', budget_reset_at: '2026-12-01T00:00:00Z', spend: 5.04, remaining: 4.96, spend_scope: 'period' }),
        mkRow('charlie', { budget_period: '1d', max_budget: 0.3, budget_duration: '1d', spend: 0.30, spend_scope: 'period' }),
      ] },
    );
    const texts = w.findAll('[data-test="user-usage-period"]').map((c) => c.text());
    expect(texts).toHaveLength(2);
    expect(texts.some((x) => x.includes('月') && x.includes('$5.04'))).toBe(true);
    expect(texts.some((x) => x.includes('日') && x.includes('$0.30'))).toBe(true);
    // hover 全文用完整词，不拿窄列的黑话（「月」）去填 hover；且额度/重置都得到。
    const monthCell = w.findAll('[data-test="user-usage-period"]').find((c) => c.text().includes('$5.04'));
    const title = monthCell?.attributes('title') ?? '';
    expect(title).toContain('本月已用 $5.04');
    expect(title).toContain('额度 $10.00');
    expect(title).toContain('下次重置');
    // 开头必须是完整词「本月」（而不是拿窄列短标签「月」去填 hover）。
    expect(title.startsWith('本月已用')).toBe(true);
  });

  it('② spend_scope=lifetime：渲染「累」，且整表绝不出现「本周期」', async () => {
    const w = await mountView(
      [mkUser('bob', 'bobo')],
      { rows: [mkRow('bobo', { spend: 5.09, spend_scope: 'lifetime' })] },
    );
    const cell = w.find('[data-test="user-usage-lifetime"]');
    expect(cell.exists()).toBe(true);
    expect(cell.text()).toContain('累');
    expect(cell.text()).toContain('$5.09');
    expect(w.text()).not.toContain('本周期');
  });

  it('③ spend=null：那一格渲染「—」（无读数，不渲染成 0）', async () => {
    const w = await mountView(
      [mkUser('dana', 'dana')],
      { rows: [mkRow('dana', { spend: null, spend_scope: null })] },
    );
    const cell = w.find('[data-test="user-usage-unknown"]');
    expect(cell.exists()).toBe(true);
    expect(cell.text()).toBe('—');
    expect(w.text()).not.toContain('$0.00');
  });

  it('④ 网关失败（keyUsageErr）：用户行仍渲染，那一格是「—」', async () => {
    const w = await mountView([mkUser('eve', 'eve')], null); // key-usage 返 502
    expect(w.text()).toContain('eve'); // 用户列表不受影响
    expect(w.find('[data-test="user-usage-period"]').exists()).toBe(false);
    expect(w.find('[data-test="user-usage-lifetime"]').exists()).toBe(false);
    const cell = w.find('[data-test="user-usage-unknown"]');
    expect(cell.exists()).toBe(true);
    expect(cell.text()).toBe('—');
  });

  it('⑤ 表头 th 数与每行 td 数都是 11', async () => {
    const w = await mountView(
      [mkUser('alice', 'alpha')],
      { rows: [mkRow('alpha', { budget_period: '1mo', spend: 1, spend_scope: 'period' })] },
    );
    expect(w.findAll('thead th').length).toBe(11);
    const row = w.find('[data-test="user-row"]');
    expect(row.exists()).toBe(true);
    expect(row.findAll('td').length).toBe(11);
  });

  // 周期短标签的**来源**判据：`spend` 按网关的 `budget_duration` 归零，所以标签也得跟它——
  // DB 说「每月」而 key 实为 `1d` 时显示「日」；白名单外的周期（`7d` ⇒ 网关语义是「每周一」）
  // 不许猜成日/月，走未知标签（猜错就是把一周的钱当成一个月的钱）。
  it('⑥ 周期短标签跟网关 budget_duration：1d 压过 DB 的 1mo；白名单外走未知标签', async () => {
    const w = await mountView(
      [mkUser('frank', 'frank'), mkUser('gina', 'gina')],
      { rows: [
        mkRow('frank', { budget_period: '1mo', budget_duration: '1d', spend: 0.42, spend_scope: 'period' }),
        mkRow('gina', { budget_period: '1mo', budget_duration: '7d', spend: 1.5, spend_scope: 'period' }),
      ] },
    );
    const texts = w.findAll('[data-test="user-usage-period"]').map((c) => c.text());
    expect(texts.some((x) => x.startsWith('日') && x.includes('$0.42'))).toBe(true);
    expect(texts.some((x) => x.startsWith('?') && x.includes('$1.50'))).toBe(true);
    expect(texts.some((x) => x.startsWith('月'))).toBe(false);
    // 周期认不出来那一格：hover 得说「周期未知」，不能拿「本月」糊弄。
    const unknownCell = w.findAll('[data-test="user-usage-period"]').find((c) => c.text().startsWith('?'));
    expect(unknownCell?.attributes('title') ?? '').toContain('周期未知');
  });
});

// ── issue #828 P2：管理台「默认语言」三档（表单回显与保存 + 列表列）───────────────
describe('AdminUsersView「默认语言」三档（mount + fetch 桩，#828）', () => {
  beforeEach(() => { setActivePinia(createPinia()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const mk = (login: string, locale: string | null | undefined): AdminUser =>
    ({
      id: `u-${login}`, login, display_name: login, email: null, mail_otp_enabled: false,
      totp_login_enabled: true, file_upload_enabled: false, locale,
      role: 'fde', fde_name: login, status: 'active', totp_enabled: false,
      last_login_at: null, last_activity_at: null, onboarding: null, offboarding: null,
    } as unknown as AdminUser);

  let patchBodies: string[];
  async function mountWith(users: AdminUser[]) {
    patchBodies = [];
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'PATCH') { patchBodies.push(String(init.body)); return json(200, { user: {} }); }
      // issue #1213 第一片：用户列表现在是服务端分页的（GET /api/admin/users?q=&page=&page_size=）
      // ⇒ 桩按「路径前缀」匹配（含 query），不再用逐字等于。
      if (matchesUsersList(url)) return json(200, { items: users });
      if (url === '/api/admin/llm/key-usage') return json(200, { rows: [] });
      return json(200, { items: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    return w;
  }

  // 工单 261214-21（用户 2026-12-14 拍板）：**「跟随浏览器」这一档取消**——库里 NOT NULL，
  // 旧数据/缺键一律按平台默认 `zh-CN` 渲染（不再是第三档）。
  it('列表列：zh-CN→简体中文、en→English；旧 null / 缺键按 zh-CN 渲染', async () => {
    const w = await mountWith([mk('a', null), mk('b', 'zh-CN'), mk('c', 'en'), mk('d', undefined)]);
    const texts = w.findAll('[data-test="user-locale-cell"]').map((c) => c.text());
    expect(texts).toEqual(['简体中文', '简体中文', 'English', '简体中文']);
    expect(w.text()).not.toContain('admin.fde.locale'); // 不出现裸 i18n key
    expect(w.text()).not.toContain('跟随浏览器'); // 这一档已取消
  });

  it('表单只剩两档，旧 null 回显「简体中文」（必须选一个语言）', async () => {
    const w = await mountWith([mk('a', null)]);
    await w.find('[data-test="edit-user"]').trigger('click');
    const sel = w.find('[data-test="edit-locale"]');
    expect(sel.findAll('option').map((o) => o.text())).toEqual(['简体中文', 'English']);
    const el = sel.element as unknown as HTMLSelectElement;
    expect(el.options[el.selectedIndex]?.text).toBe('简体中文');
    expect(el.value).not.toBe('null');
  });

  it('选「简体中文」保存 ⇒ PATCH body 里 locale:"zh-CN"', async () => {
    const w = await mountWith([mk('a', null)]);
    await w.find('[data-test="edit-user"]').trigger('click');
    await w.find('[data-test="edit-locale"]').setValue('zh-CN');
    await w.find('[data-test="user-profile-form"]').trigger('submit');
    await flushPromises();
    expect(patchBodies.some((b) => JSON.parse(b).locale === 'zh-CN')).toBe(true);
  });

  it('当前 en 回显 English，改选「简体中文」保存 ⇒ PATCH body 里 locale:"zh-CN"（不再有 null 档）', async () => {
    const w = await mountWith([mk('a', 'en')]);
    await w.find('[data-test="edit-user"]').trigger('click');
    const sel = w.find('[data-test="edit-locale"]');
    const el = sel.element as unknown as HTMLSelectElement;
    expect(el.options[el.selectedIndex]?.text).toBe('English'); // 回显正确
    await sel.setValue('zh-CN');
    await w.find('[data-test="user-profile-form"]').trigger('submit');
    await flushPromises();
    expect(patchBodies.some((b) => JSON.parse(b).locale === 'zh-CN')).toBe(true);
    expect(patchBodies.some((b) => JSON.parse(b).locale === null)).toBe(false);
  });

  it('英文态下字段名是 Default language（DOM 文本，非裸 key）', async () => {
    const w = await mountWith([mk('a', null)]);
    await w.find('[data-test="edit-user"]').trigger('click');
    setLocale('en');
    await flushPromises();
    const panel = w.find('[data-test="edit-panel-profile"]');
    expect(panel.text()).toContain('Default language');
    expect(panel.text()).not.toContain('Follow browser'); // 工单 261214-21：这一档已取消
    expect(panel.text()).not.toContain('admin.fde.defaultLanguage');
    setLocale('zh-CN');
  });
});

// ── issue #817：用户表列简化 + 版式总则（断言只认 DOM，不用 w.emitted）────────────────────
// 列序账（#817 只改语义与样式，**列序与下标一个没动**，下一个人别照旧文案猜下标）：
//   0 登录名 / 1 显示名 / 2 角色 / 3 默认语言 / 4 FDE / 5 MFA / 6 状态 / 7 工位（原「开户 / 下线」）
//   / 8 周期·用量 / 9 最后活动 / 10 操作。共 11 列。
describe('issue #817：工位列四态一行 + 状态形状 + 动作图标 + 版式', () => {
  // `enableAutoUnmount` 上面那个 describe 己经开过（同一个文件里调两次会直接报错），这里只补自己的副作用。
  beforeEach(() => { setActivePinia(createPinia()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const mkSeatUser = (login: string, over: Record<string, unknown> = {}): AdminUser => ({
    id: `u-${login}`, login, display_name: login, email: null, mail_otp_enabled: false,
    totp_login_enabled: true, file_upload_enabled: false,
    role: 'fde', fde_name: `${login}-fde`, status: 'active', totp_enabled: false,
    last_login_at: null, last_activity_at: null, onboarding: null, offboarding: null,
    ...over,
  } as unknown as AdminUser);

  async function mountSeat(users: AdminUser[]) {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // issue #1213 第一片：用户列表现在是服务端分页的（GET /api/admin/users?q=&page=&page_size=）
      // ⇒ 桩按「路径前缀」匹配（含 query），不再用逐字等于。
      if (matchesUsersList(url)) return json(200, { items: users });
      return json(200, { items: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    return w;
  }

  /** 第 7 格（工位）本体。 */
  const seatCellOf = (w: Awaited<ReturnType<typeof mountSeat>>, row = 0) =>
    w.findAll('[data-test="user-row"]')[row].findAll('td')[7];

  it('① 工位列四态各一格：— / 就绪 / 已下线 / 下线中，且每格只有一行文本', async () => {
    const w = await mountSeat([
      mkSeatUser('fresh'),
      mkSeatUser('ready', { onboarding: { state: 'done', step: null, error: null } }),
      mkSeatUser('gone', { offboarding: { state: 'done', step: null, error: null, workspace_purge_after: null } }),
      mkSeatUser('leaving', { offboarding: { state: 'pending', step: null, error: null, workspace_purge_after: null } }),
    ]);
    const cells = [0, 1, 2, 3].map((i) => seatCellOf(w, i));
    expect(cells.map((c) => c.text())).toEqual(['—', '就绪', '已下线', '下线中']);
    // 「每格只有一行」是这一列的核心判据：旧形态是 onboarding 一行 + offboarding 一行 + 保留中一行。
    // 只断言 `text()` 不含 \n 不够（VTU 会把文本压平），所以同时读**真实 DOM 的 textContent**。
    for (const [i, cell] of cells.entries()) {
      expect(cell.text(), `第 ${i} 格出现换行`).not.toContain('\n');
      expect(cell.element.textContent ?? '', `第 ${i} 格 DOM 文本出现换行`).not.toContain('\n');
      expect(cell.element.querySelectorAll('div').length, `第 ${i} 格不许再叠多个块`).toBe(1);
    }
    // 颜色档：默认态淡、已下线黑（异常才值得读）
    expect(seatCellOf(w, 1).html()).toContain('text-black/45');
    expect(seatCellOf(w, 2).find('[data-test="offboarding-status"]').attributes('class')).toContain('text-black');
  });

  it('② 「workspace 保留中」不再出现在可见文本里，但在 :title 里', async () => {
    const w = await mountSeat([
      mkSeatUser('gone', {
        offboarding: { state: 'done', step: null, error: null, workspace_purge_after: '2026-12-01T00:00:00.000Z' },
      }),
    ]);
    const cell = seatCellOf(w);
    expect(cell.text()).toBe('已下线');
    expect(cell.text()).not.toContain('workspace');
    expect(cell.text()).not.toContain('保留中');
    expect(w.find('[data-test="user-row"]').text(), '整行都不得把清理排期印成常驻文案').not.toContain('workspace 保留中');
    const title = cell.find('[data-test="offboarding-status"]').attributes('title') ?? '';
    expect(title).toContain('工位 gone-fde');
    expect(title).toContain('已下线');
    expect(title).toContain('workspace 保留中');
  });

  it('③ 状态列用形状区分：✓ 活跃 / ◌ 已停用 / ⊘ 待凭据（且活跃仍是 green-700）', async () => {
    const w = await mountSeat([
      mkSeatUser('on'),
      mkSeatUser('off', { status: 'disabled' }),
      mkSeatUser('pending', { status: 'awaiting_credential' }),
    ]);
    const statusCol = (row: number) => w.findAll('[data-test="user-row"]')[row].findAll('td')[6];
    expect(statusCol(0).text()).toContain('✓');
    expect(statusCol(0).text()).toContain('活跃');
    expect(statusCol(0).text(), '装饰点已退场').not.toMatch(/[●○]/);
    // 绿色是**合法取值**（活跃就是绿），不许靠加深补语义 ⇒ 档位必须还是 green-700。
    expect(statusCol(0).html()).toContain('text-green-700');
    expect(statusCol(1).text()).toContain('◌');
    expect(statusCol(2).text()).toContain('⊘');
    expect(statusCol(2).text()).toContain('等待凭据');
  });

  it('④ 动作列（#817 步 5 纯图标）：三个控件都有 <svg>、无可见文字、aria-label 与 title 非空；停用危险方向红色', async () => {
    const w = await mountSeat([
      mkSeatUser('alice'), // 启用态 ⇒ toggle 是「停用」危险动作
      mkSeatUser('nobody', { fde_name: null }),
      mkSeatUser('gone', { status: 'disabled' }), // 停用态 ⇒ toggle 是「启用」非破坏动作
    ]);
    const row = w.findAll('[data-test="user-row"]')[0];
    // 会话/文件：纯图标 folder，无可见文字，语义全在 aria-label + title（都是完整 t() 文案）。
    const link = row.find('[data-test="seat-content-link"]');
    expect(link.exists()).toBe(true);
    expect(link.find('svg').exists(), '图标化 = 纯图标').toBe(true);
    expect(link.find('svg').attributes('data-icon')).toBe('folder');
    expect(link.text().trim(), '纯图标：不该有可见文字').toBe('');
    expect(link.attributes('aria-label'), 'aria-label 承载读屏全词').toBe('会话/文件');
    expect(link.attributes('title'), 'title 承载 hover 全词').toBe('会话/文件');
    // 编辑：纯图标 pencil。
    const edit = row.find('[data-test="edit-user"]');
    expect(edit.find('svg').exists()).toBe(true);
    expect(edit.find('svg').attributes('data-icon')).toBe('pencil');
    expect(edit.text().trim(), '纯图标：不该有可见文字').toBe('');
    expect(edit.attributes('aria-label'), 'aria-label 非空').toBe('编辑');
    expect(edit.attributes('title'), 'title 非空').toBe('编辑');
    // 启用/停用（危险方向）：纯图标 pause + 红色类 + 全词（颜色不是唯一信号）。
    const toggle = row.find('[data-test="toggle-user-status"]');
    expect(toggle.exists()).toBe(true);
    expect(toggle.find('svg').exists(), '危险动作也是纯图标').toBe(true);
    expect(toggle.find('svg').attributes('data-icon'), '启用态的 toggle 是停用方向 ⇒ pause').toBe('pause');
    expect(toggle.text().trim(), '纯图标：不该有可见文字').toBe('');
    expect(toggle.attributes('aria-label'), 'aria-label 承载危险动作全词').toBe('停用');
    expect(toggle.attributes('title'), 'title 承载危险动作全词').toBe('停用');
    const toggleCls = toggle.attributes('class') ?? '';
    expect(toggleCls, '停用（危险方向）必须带红色文字类').toContain('text-red-600');
    expect(toggleCls, '停用（危险方向）必须带红色边框类（red-500：red-300 约 2:1 作边界太淡）').toContain('border-red-500');
    // 停用态 ⇒ 启用（非破坏）⇒ play 图标 + 中性（不带红）。
    const offRow = w.findAll('[data-test="user-row"]')[2];
    const offToggle = offRow.find('[data-test="toggle-user-status"]');
    expect(offToggle.exists(), '停用态（无 offboarding）仍应有启用按钮').toBe(true);
    expect(offToggle.find('svg').attributes('data-icon'), '停用态的 toggle 是启用方向 ⇒ play').toBe('play');
    expect(offToggle.text().trim(), '纯图标：不该有可见文字').toBe('');
    expect(offToggle.attributes('aria-label')).toBe('启用');
    const offCls = offToggle.attributes('class') ?? '';
    expect(offCls, '启用（非破坏）不得带红色文字类').not.toContain('text-red-600');
    expect(offCls, '启用（非破坏）不得带红色边框类').not.toContain('border-red-500');
    // 没有工位的人没有「会话/文件」入口（#727 的既有口径，别在图标化时顺手丢掉）
    expect(w.findAll('[data-test="user-row"]')[1].find('[data-test="seat-content-link"]').exists()).toBe(false);
  });

  it('⑤ 版式：容器 overflow-x-auto、table 有 min-width、登录名等宽、列宽总和仍是 100', async () => {
    const w = await mountSeat([mkSeatUser('alice')]);
    const scroller = w.find('[data-test="user-table-scroll"]');
    expect(scroller.exists(), '横向滚动容器没了').toBe(true);
    expect(scroller.attributes('class')).toContain('overflow-x-auto');
    const table = w.find('[data-test="user-table"]');
    expect(table.attributes('style') ?? '', 'table 的 min-width 没了 ⇒ 窄屏会拆行而不是横滚')
      .toMatch(/min-width:\s*1150px/);
    expect(w.findAll('[data-test="user-row"]')[0].findAll('td')[0].attributes('class'))
      .toContain('font-mono'); // 登录名是机器标识符
    expect(w.find('[data-test="user-row"]').findAll('td')[2].attributes('class') ?? '')
      .not.toContain('font-mono'); // 角色是分类，继续比例字体
    // 全表单行：规则必须真的钉在 th/td 上（只写容器会被 .truncate 之类盖回去）
    const styleBlock = /<style scoped>([\s\S]*?)<\/style>/.exec(adminUsersViewSource)?.[1] ?? '';
    expect(styleBlock, '找不到版式 <style> 块').not.toBe('');
    expect(styleBlock).toMatch(/\.user-table-scroll\s+th,\s*\.user-table-scroll\s+td\s*\{[^}]*white-space:\s*nowrap/);
    expect(styleBlock.replace(/\/\*[\s\S]*?\*\//g, ''), '红线：不许用「允许切词」补窄列')
      .not.toMatch(/overflow-wrap|word-break/);
    // 列宽账：11 个 col，总和必须 = 100
    const widths = [...adminUsersViewSource.matchAll(/<col class="w-\[(\d+)%\]">/g)].map((m) => Number(m[1]));
    expect(widths).toHaveLength(11);
    expect(widths.reduce((a, b) => a + b, 0)).toBe(100);
  });

  it('⑥ failed 态的两个重试按钮仍在同一格内（图标化 / 单行化不许把它们弄丢）', async () => {
    const w = await mountSeat([
      mkSeatUser('ib', { onboarding: { state: 'failed', step: null, error: 'Docker unavailable' } }),
      mkSeatUser('ob', {
        status: 'disabled',
        offboarding: { state: 'failed', step: 'stop-container', error: 'Docker unavailable', workspace_purge_after: null },
      }),
    ]);
    const ib = seatCellOf(w, 0);
    expect(ib.find('[data-test="retry-onboarding"]').exists()).toBe(true);
    expect(ib.text()).toContain('失败');
    expect(ib.find('[data-test="onboarding-status"]').attributes('title')).toBe('Docker unavailable');
    const ob = seatCellOf(w, 1);
    expect(ob.find('[data-test="retry-offboarding"]').exists()).toBe(true);
    expect(ob.text()).toContain('下线失败');
    expect(ob.text()).toContain('停止 FDE 容器'); // 失败步骤仍是可见文本（不是只藏在 hover）
    expect(ob.find('[data-test="offboarding-status"]').attributes('title')).toBe('Docker unavailable');
  });
});

// ── issue #648：FDE 名漂移——行上红标 + 登录名旁 `!`，点开列原因（mount + fetch 桩）─────
describe('AdminUsersView FDE 名漂移（标红 + `!` 展开，#648）', () => {
  // enableAutoUnmount 已在上面开过（同文件调两次会报错），这里只补自己的副作用。
  beforeEach(() => { setActivePinia(createPinia()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const mkDriftUser = (login: string, drift: unknown): AdminUser => ({
    id: `u-${login}`, login, display_name: login, email: null, mail_otp_enabled: false,
    totp_login_enabled: true, file_upload_enabled: false,
    role: 'fde', fde_name: `${login}-new`, status: 'active', totp_enabled: false,
    last_login_at: null, last_activity_at: null, onboarding: null, offboarding: null,
    fde_name_drift: drift,
  } as unknown as AdminUser);

  async function mountDrift(users: AdminUser[]) {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      // issue #1213 第一片：用户列表现在是服务端分页的（GET /api/admin/users?q=&page=&page_size=）
      // ⇒ 桩按「路径前缀」匹配（含 query），不再用逐字等于。
      if (matchesUsersList(url)) return json(200, { items: users });
      return json(200, { items: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    return w;
  }

  const DRIFT = {
    ok: false,
    reasons: [
      { table: 'containers', expected: 'fde-alice-new', actual: 'fde-alice' },
      { table: 'fde_networks', expected: 'fde-alice-new', actual: 'fde-alice' },
    ],
  };

  it('① 漂移用户 ⇒ 行上有红标 class、有 fde-drift-toggle；点击后原因里能看到 containers', async () => {
    const w = await mountDrift([mkDriftUser('alice', DRIFT)]);
    const row = w.find('[data-test="user-row"]');
    expect(row.attributes('class'), '漂移行必须有红标（左色条）').toContain('border-l-red-500');
    const toggle = row.find('[data-test="fde-drift-toggle"]');
    expect(toggle.exists(), '登录名旁必须有 `!`').toBe(true);
    // 未点击前不展开原因。
    expect(w.text(), '未展开时不得把原因印出来').not.toContain('containers');
    await toggle.trigger('click');
    await flushPromises();
    expect(w.text(), '展开后必须能看到 containers 这条原因').toContain('containers');
    expect(w.text()).toContain('fde-alice'); // actual 值也要可见
    expect(w.text()).toContain('fde-alice-new'); // expected 值也要可见
  });

  it('② 正常用户 ⇒ 没有 fde-drift-toggle、没有红标（反向判据：ok:true / 缺键 / null 都不标红）', async () => {
    const w = await mountDrift([
      mkDriftUser('ok', { ok: true, reasons: [] }),
      mkDriftUser('null', null),
      { ...mkDriftUser('missing', null), fde_name_drift: undefined } as AdminUser,
    ]);
    const rows = w.findAll('[data-test="user-row"]');
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.find('[data-test="fde-drift-toggle"]').exists(), 'ok/缺键/null 都不渲染 `!`').toBe(false);
      expect(row.attributes('class') ?? '', 'ok/缺键/null 都不标红').not.toContain('border-l-red-500');
    }
  });
});

// #1011：删号确认框的确认判据改成大小写无关（口径与后端一致；UI 层是 JS 归一，
// 真正唯一性以 SQL 侧 lower() 为准）。
// 手法：真 mount + 请求桩的 DOM 断言（同本文件 #800 那批）。**不再断源码切片**：
// 上一版这里用 `adminUsersViewSource.indexOf('const deleteMatchesLogin')` + `toContain('toLowerCase()')`，
// 那是拿实现形状当判据——写个等价的其它实现就假红，形状在而行为错掉就假绿。
describe('#1011 删号确认框：确认判据大小写无关（mount + DOM）', () => {
  // 本文件已在 #800 那批里调过 enableAutoUnmount(afterEach)（一个文件只能调一次），这里直接复用。
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const userOf = (login: string): AdminUser => ({
    id: `u-${login}`, login, display_name: login, email: null, mail_otp_enabled: false,
    totp_login_enabled: true, file_upload_enabled: false,
    role: 'fde', fde_name: login, status: 'active', totp_enabled: false,
    last_login_at: null, last_activity_at: null, onboarding: null, offboarding: null,
  } as unknown as AdminUser);

  /**  mount 到“删号确认框已打开”这一步（编辑抽屉 → 危险区 → 删除入口）。 */
  async function mountWithDeleteModal(login: string) {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (matchesUsersList(url)) return json(200, { items: [userOf(login)] });
      return json(200, { items: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    await w.find('[data-test="edit-user"]').trigger('click');
    await flushPromises();
    await w.find('[data-test="edit-tab-danger"]').trigger('click');
    await flushPromises();
    const opener = w.find('[data-test="open-user-delete"]');
    expect(opener.exists(), '危险区里要有「删除用户」入口').toBe(true);
    await opener.trigger('click');
    await flushPromises();
    expect(w.find('[data-test="user-delete-modal"]').exists(), '确认框要打开').toBe(true);
    return w;
  }

  it('填大小写变体（ERic）即解禁确认按钮；原样填写照常解禁；填错名字仍禁用', async () => {
    const w = await mountWithDeleteModal('eric');
    const input = w.find('[data-test="delete-login-confirmation"]');
    const btn = () => w.find('[data-test="confirm-user-delete"]');

    expect(btn().attributes('disabled'), '什么都没填时按钮应禁用').toBeDefined();

    await input.setValue('ERic');
    await flushPromises();
    expect(btn().attributes('disabled'),
      '库里是 eric，填 `ERic` 必须解禁——这正是本单修的缺陷').toBeUndefined();

    await input.setValue('eric');
    await flushPromises();
    expect(btn().attributes('disabled'), '原样填写照常解禁（放宽不是只认大写输入）').toBeUndefined();

    await input.setValue('erica');
    await flushPromises();
    expect(btn().attributes('disabled'), '填错名字仍须禁用（放宽的只是大小写）').toBeDefined();
  });
});

describe('AdminUsersView 开户主模型接受 vision（mount + fetch 桩，fix-261211-05）', () => {
  // 本文件已在 #800 那批里调过 enableAutoUnmount(afterEach)（一个文件只能调一次），这里直接复用。
  beforeEach(() => { setActivePinia(createPinia()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  async function mountViewWithProviders(items: unknown[]) {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/admin/llm/providers') return json(200, { items });
      return json(200, { items: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    await w.find('[data-test="open-add-user"]').trigger('click');
    await flushPromises();
    return w;
  }

  const optTexts = (w: Awaited<ReturnType<typeof mountViewWithProviders>>, sel: string) =>
    w.find(sel).findAll('option').map((o) => o.text().trim());

  it('provider 只有 type=vision 且 tool_calling 的启用模型时，该 provider 仍进开户可选列表，且该模型进主模型下拉', async () => {
    const w = await mountViewWithProviders([
      {
        id: 'pv', name: 'visiononly', base_url: 'https://vision.example.com/v1', enabled: true,
        models: [
          { id: 'mv', provider_id: 'pv', model_id: 'pk-mv', model_name: 'kimi-vision', name: 'Kimi Vision', type: 'vision', tool_calling: true, context_window: null, enabled: true },
        ],
      },
    ]);
    // 可用人选判定：只有 vision 模型的 provider 不能再被筛掉（旧判据 model.type === 'text' 会把它弄没）。
    expect(optTexts(w, '[data-test="new-user-llm-provider"]')).toContain('visiononly');

    await w.find('[data-test="new-user-llm-provider"]').setValue('pv');
    await flushPromises();
    expect(optTexts(w, '[data-test="new-user-main-model"]')).toContain('Kimi Vision (kimi-vision)');
  });

  // ── #1091 修复轮（切片 3，评审第 5 条）：三个下拉的候选项必须「恰好等于」单源表推出的集合。
  // 上面那条钉的是「vision 应该出现」；本条钉「不多不少」。期望集合当场由 `@shared/llm-slots`
  // 推（本文件不写第二份类型白名单），“import 了单源但判据仍写死类型”会当场红。
  const ALL_TYPE_MODELS = [
    { id: 'at-text', provider_id: 'pv', model_id: 'pk-at-text', model_name: 'n-text', name: 'N Text', type: 'text', tool_calling: true, context_window: null, enabled: true },
    { id: 'at-emb', provider_id: 'pv', model_id: 'pk-at-emb', model_name: 'n-emb', name: 'N Emb', type: 'embedding', tool_calling: true, context_window: null, enabled: true },
    { id: 'at-vis', provider_id: 'pv', model_id: 'pk-at-vis', model_name: 'n-vis', name: 'N Vis', type: 'vision', tool_calling: true, context_window: null, enabled: true },
    { id: 'at-rerank', provider_id: 'pv', model_id: 'pk-at-rerank', model_name: 'n-rerank', name: 'N Rerank', type: 'rerank', tool_calling: true, context_window: null, enabled: true },
    { id: 'at-tts', provider_id: 'pv', model_id: 'pk-at-tts', model_name: 'n-tts', name: 'N Tts', type: 'audio-tts', tool_calling: true, context_window: null, enabled: true },
    { id: 'at-stt', provider_id: 'pv', model_id: 'pk-at-stt', model_name: 'n-stt', name: 'N Stt', type: 'audio-stt', tool_calling: true, context_window: null, enabled: true },
    { id: 'at-img', provider_id: 'pv', model_id: 'pk-at-img', model_name: 'n-img', name: 'N Img', type: 'image-gen', tool_calling: true, context_window: null, enabled: true },
    // 类型在主槽那一行里，但不支持工具调用 → 只能被 tool_calling 这条筛掉。
    { id: 'at-text-no-tc', provider_id: 'pv', model_id: 'pk-at-no-tc', model_name: 'n-no-tc', name: 'N NoTc', type: 'text', tool_calling: false, context_window: null, enabled: true },
  ];
  const optionIds = (w: Awaited<ReturnType<typeof mountViewWithProviders>>, sel: string) => w
    .find(sel)
    .findAll('option')
    .map((o) => o.attributes('value'))
    .filter((v) => v !== undefined && v !== '');
  const expectedIdsFor = (slot: keyof typeof SLOT_MODEL_TYPES) => ALL_TYPE_MODELS
    .filter((m) => m.enabled === true
      && SLOT_MODEL_TYPES[slot].includes(m.type)
      && (slot !== 'main' || m.tool_calling === true))
    .map((m) => m.id);

  it('三个模型下拉的候选项恰好等于单源表推出的集合（全网关类型 × 全槽位）', async () => {
    const w = await mountViewWithProviders([
      { id: 'pv', name: 'alltypes', base_url: 'https://alltypes.example.com/v1', enabled: true, models: ALL_TYPE_MODELS },
    ]);
    await w.find('[data-test="new-user-llm-provider"]').setValue('pv');
    await flushPromises();

    expect(optionIds(w, '[data-test="new-user-main-model"]').sort()).toEqual(expectedIdsFor('main').sort());
    expect(optionIds(w, '[data-test="new-user-embedding-model"]').sort()).toEqual(expectedIdsFor('embedding').sort());
    expect(optionIds(w, '[data-test="new-user-vision-model"]').sort()).toEqual(expectedIdsFor('vision').sort());

    // 防自证：表推出的集合不得为空，夹具必须真的覆盖 7 种网关类型。
    expect(expectedIdsFor('main').length).toBeGreaterThan(0);
    expect(expectedIdsFor('embedding').length).toBeGreaterThan(0);
    expect(expectedIdsFor('vision').length).toBeGreaterThan(0);
    expect(new Set(ALL_TYPE_MODELS.map((m) => m.type)).size).toBe(7);
  });

  // issue #1174：定价不全（后端 available=false）的模型不进开户下拉，也不会让 provider 变不可选。
  it('#1174 定价不全（available=false）的模型不进主模型下拉，同供应商其它模型仍在', async () => {
    const w = await mountViewWithProviders([
      {
        id: 'pv', name: 'mixed', base_url: 'https://mixed.example.com/v1', enabled: true,
        models: [
          { id: 'm-incomplete', provider_id: 'pv', model_id: 'pk-incomplete', model_name: 'no-cache', name: 'No Cache', type: 'text', tool_calling: true, context_window: null, enabled: true, pricing_configured: true, cache_pricing_configured: false, available: false },
          { id: 'm-full', provider_id: 'pv', model_id: 'pk-full', model_name: 'full', name: 'Full', type: 'text', tool_calling: true, context_window: null, enabled: true, pricing_configured: true, cache_pricing_configured: true, available: true },
        ],
      },
    ]);
    await w.find('[data-test="new-user-llm-provider"]').setValue('pv');
    await flushPromises();
    expect(optTexts(w, '[data-test="new-user-llm-provider"]')).toContain('mixed');
    expect(optionIds(w, '[data-test="new-user-main-model"]')).toEqual(['m-full']);
  });
});

// ── issue #1163（Milestone A）：按用户「外网访问」开关（迁移 0060）─────
// 钉三件事：① 勾选框按 DTO 渲染（true ⇒ 已勾、false ⇒ 未勾），文案不是键名；
// ② 保存只发**一个** PATCH，载荷恰好 `{ internet_access_enabled: <boolean> }`（不夹带别的字段）；
// ③ 成功后有反馈文案，且勾选框跟服务端回读对齐（不是只改本地）。
describe('AdminUsersView · 外网访问开关（per-user，#1163）', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const userOf = (internetAccess: boolean): AdminUser => ({
    id: 'u-alice', login: 'alice', display_name: 'Alice', email: null, mail_otp_enabled: false,
    totp_login_enabled: true, file_upload_enabled: false, internet_access_enabled: internetAccess,
    role: 'fde', fde_name: 'alice', status: 'active', totp_enabled: false,
    last_login_at: null, last_activity_at: null, onboarding: null, offboarding: null,
  } as unknown as AdminUser);

  /** mount 到「Edit → Security 已打开」，返回该节与全部 PATCH 载荷（body 已解析）。 */
  async function mountWithSecurity(internetAccess: boolean) {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    let current: { items: Array<Record<string, unknown>> } = {
      items: [userOf(internetAccess) as unknown as Record<string, unknown>],
    };
    const patches: Array<Record<string, unknown>> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method;
      if (matchesUsersList(url) && !method) return json(200, current);
      if (url === '/api/admin/users/u-alice' && method === 'PATCH') {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        patches.push(body);
        // 服务端语义：接受该字段 ⇒ 下一次 GET 回读就是新值（fake 照 PATCH 更新列表，不好心兼平）。
        current = {
          items: current.items.map((u) => (u.id === 'u-alice' ? { ...u, ...body } : u)),
        };
        return json(200, { user: current.items[0] });
      }
      return json(200, { items: [] });
    });
    vi.stubGlobal('fetch', fetchFn);
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    await w.find('[data-test="edit-user"]').trigger('click');
    await flushPromises();
    await w.find('[data-test="edit-tab-security"]').trigger('click');
    await flushPromises();
    return {
      w,
      fetchFn,
      patches,
      section: () => w.get('[data-test="internet-access-section"]'),
    };
  }

  const isChecked = (w: { element: Element }) => (w.element as HTMLInputElement).checked;

  it('① DTO=true ⇒ 勾选框渲染且初始为已勾，保存可用，文案已 i18n（不是键名）', async () => {
    const { w, section } = await mountWithSecurity(true);
    const box = section().get('[data-test="edit-internet-access"]');
    expect(isChecked(box), 'DTO true ⇒ 勾选框必须已勾').toBe(true);
    expect((section().get('[data-test="save-internet-access"]').element as HTMLButtonElement).disabled)
      .toBe(false);
    expect(section().text(), '键插错层级的老事故：界面上直接出现键名').not.toContain('admin.fde.internetAccess');
    expect(section().text()).toContain('外网访问');
    expect(section().text()).toContain('允许访问外网');
    w.unmount();
  });

  it('② DTO=false ⇒ 初始未勾；勾上后保存发单个 PATCH {internet_access_enabled:true} 并有成功反馈', async () => {
    const { w, fetchFn, patches, section } = await mountWithSecurity(false);
    expect(isChecked(section().get('[data-test="edit-internet-access"]'))).toBe(false);
    // 用 `setValue` 而不是 `trigger('click')`：本控件住在 `<label>` 里，实测 `trigger('click')`
    // 在这棵 DOM 树上对勾选框的净效果为零（PATCH 仍发初值）。`setValue` 直接落 `checked` + 触发 `change`，
    // 钉的是 v-model 的真接线，不拿事件数量当判据。
    await section().get('[data-test="edit-internet-access"]').setValue(true);
    await section().get('[data-test="save-internet-access"]').trigger('click');
    await flushPromises();
    const calls = fetchFn.mock.calls.filter(([input, init]) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return url === '/api/admin/users/u-alice' && init?.method === 'PATCH';
    });
    expect(calls, '保存只该发一个 PATCH').toHaveLength(1);
    expect(patches).toEqual([{ internet_access_enabled: true }]);
    expect(section().text(), '必须有成功反馈').toContain('外网访问设置已保存');
    expect(isChecked(section().get('[data-test="edit-internet-access"]')), '回读后必须对齐').toBe(true);
    w.unmount();
  });

  it('③ DTO=true ⇒ 取消勾选后保存发单个 PATCH {internet_access_enabled:false}', async () => {
    const { w, patches, section } = await mountWithSecurity(true);
    await section().get('[data-test="edit-internet-access"]').setValue(false);
    await section().get('[data-test="save-internet-access"]').trigger('click');
    await flushPromises();
    expect(patches, `载荷只该含这一字段，实得：${JSON.stringify(patches)}`).toHaveLength(1);
    expect(patches[0]).toEqual({ internet_access_enabled: false });
    expect(isChecked(section().get('[data-test="edit-internet-access"]'))).toBe(false);
    expect(section().text()).toContain('外网访问设置已保存');
    w.unmount();
  });
});

// ── issue #1213：服务端**页码式**分页（页码条 / 搜索回第 1 页 / 切条数回第 1 页 / 轮询只刷当前页 / key-usage 截断提示）──
describe('AdminUsersView 页码式分页（mount + fetch 桩，issue #1213）', () => {
  // `enableAutoUnmount` 本文件已在前面调过（同一文件里调两次直接报错），这里只补自己的副作用。
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  const mkUser = (login: string, over: Record<string, unknown> = {}): AdminUser => ({
    id: `u-${login}`, login, display_name: login, email: null, mail_otp_enabled: false,
    totp_login_enabled: true, file_upload_enabled: false,
    role: 'fde', fde_name: `${login}-fde`, status: 'active', totp_enabled: false,
    last_login_at: null, last_activity_at: null, onboarding: null, offboarding: null,
    ...over,
  } as unknown as AdminUser);

  interface MountOpts {
    users?: AdminUser[];
    total?: number;
    totalPages?: number;
    keyUsage?: { rows: unknown[]; truncated?: boolean };
  }

  /** 服务端分页桩：响应带 `pagination`（page/page_size 回显请求值），未给 total 时按 items 条数算。 */
  function pagedBody(url: string, items: AdminUser[], opts: MountOpts) {
    const u = new URL(url, 'http://x');
    const total = opts.total ?? items.length;
    const pageSize = Number(u.searchParams.get('page_size') ?? 10);
    return json(200, {
      items,
      pagination: {
        page: Number(u.searchParams.get('page') ?? 1),
        page_size: pageSize,
        total,
        total_pages: opts.totalPages ?? Math.ceil(total / pageSize),
      },
    });
  }

  async function mountPaged(opts: MountOpts = {}) {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    const urls: string[] = [];
    const handler = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (matchesUsersList(url)) {
        urls.push(url);
        return pagedBody(url, opts.users ?? [], opts);
      }
      if (url === '/api/admin/llm/key-usage') {
        return json(200, opts.keyUsage ?? { rows: [] });
      }
      return json(200, { items: [] });
    });
    vi.stubGlobal('fetch', handler);
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    return { w, urls };
  }

  it('首次加载就带服务端分页参数（page=1&page_size=10，不带 q）', async () => {
    const { urls } = await mountPaged({ users: [mkUser('alice')] });
    expect(urls).toHaveLength(1);
    const u = new URL(urls[0]!, 'http://x');
    expect(u.searchParams.get('page')).toBe('1');
    expect(u.searchParams.get('page_size')).toBe('10');
    expect(u.searchParams.has('q')).toBe(false);
    expect(u.searchParams.has('limit')).toBe(false);
    expect(u.searchParams.has('cursor')).toBe(false);
  });

  it('点页码 pagination-page-2 ⇒ 请求 page=2（带当前 page_size 与搜索词）', async () => {
    const { w, urls } = await mountPaged({ users: [mkUser('alice')], total: 25, totalPages: 3 });
    // 页码条的「上一页 / 下一页 / 页码」都在。
    expect(w.find('[data-test="users-pagination"]').exists()).toBe(true);
    await w.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();

    expect(urls).toHaveLength(2);
    const u = new URL(urls[1]!, 'http://x');
    expect(u.searchParams.get('page')).toBe('2');
    expect(u.searchParams.get('page_size')).toBe('10');
    expect(u.searchParams.has('q')).toBe(false);
  });

  it('切每页条数到 20 ⇒ 请求 page=1&page_size=20（回第 1 页）', async () => {
    const { w, urls } = await mountPaged({ users: [mkUser('alice')], total: 25, totalPages: 3 });
    // 先翻到第 2 页，再切条数：必须回第 1 页（不能停在 page=2 配 page_size=20）。
    await w.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();
    expect(new URL(urls[1]!, 'http://x').searchParams.get('page')).toBe('2');

    await w.get('[data-test="pagination-size"]').setValue('20');
    await flushPromises();

    const last = new URL(urls[urls.length - 1]!, 'http://x');
    expect(last.searchParams.get('page')).toBe('1');
    expect(last.searchParams.get('page_size')).toBe('20');
  });

  it('搜索防抖未到点时切页长 ⇒ 旧防抖被取消，只发一条带新页长与当前搜索词的请求', async () => {
    vi.useFakeTimers();
    const { w, urls } = await mountPaged({ users: [mkUser('alice')], total: 25, totalPages: 3 });
    const before = urls.length;

    await w.get('[data-test="user-search"]').setValue('ali');
    await vi.advanceTimersByTimeAsync(100); // 防抖未到点
    await w.get('[data-test="pagination-size"]').setValue('20');
    await flushPromises();

    expect(urls).toHaveLength(before + 1);
    const u = new URL(urls[urls.length - 1]!, 'http://x');
    expect(u.searchParams.get('q')).toBe('ali');
    expect(u.searchParams.get('page')).toBe('1');
    expect(u.searchParams.get('page_size')).toBe('20');

    // 旧防抖已被取消：再等过一个完整窗口不得多发一条（否则会拿旧/新参数顶掉本次请求）
    await vi.advanceTimersByTimeAsync(400);
    await flushPromises();
    expect(urls).toHaveLength(before + 1);
  });

  it('搜索走服务端：输入经防抖（300ms）后发 ?q=，且回第 1 页', async () => {
    vi.useFakeTimers();
    const { w, urls } = await mountPaged({ users: [mkUser('alice')], total: 25, totalPages: 3 });
    expect(urls).toHaveLength(1);
    // 先翻到第 2 页，再搜索 ⇒ 必须回第 1 页。
    await w.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();
    const before = urls.length;

    await w.get('[data-test="user-search"]').setValue('ali');
    // 防抖窗口内：一个请求都不多发
    await vi.advanceTimersByTimeAsync(200);
    expect(urls).toHaveLength(before);

    await vi.advanceTimersByTimeAsync(150);
    await flushPromises();
    expect(urls).toHaveLength(before + 1);
    const u = new URL(urls[before]!, 'http://x');
    expect(u.searchParams.get('q')).toBe('ali');
    expect(u.searchParams.get('page')).toBe('1');
    expect(u.searchParams.get('page_size')).toBe('10');
  });

  it('轮询（3s）只刷当前页：带当前 page / page_size / q，不把页码重置回 1', async () => {
    vi.useFakeTimers();
    const { w, urls } = await mountPaged({
      // onboarding=running ⇒ 生命周期轮询被启动
      users: [mkUser('alice', { onboarding: { state: 'running', step: null, error: null } }), mkUser('bob')],
      total: 25,
      totalPages: 3,
    });
    await w.get('[data-test="pagination-page-2"]').trigger('click');
    await flushPromises();
    const before = urls.length;
    expect(new URL(urls[before - 1]!, 'http://x').searchParams.get('page')).toBe('2');

    await vi.advanceTimersByTimeAsync(3000);
    await flushPromises();

    expect(urls).toHaveLength(before + 1);
    const u = new URL(urls[before]!, 'http://x');
    expect(u.searchParams.get('page')).toBe('2'); // 当前页，不重置
    expect(u.searchParams.get('page_size')).toBe('10');
    expect(u.searchParams.has('cursor')).toBe(false);
    // 列表没被清空 / 回到第 1 页
    expect(w.findAll('[data-test="user-row"]')).toHaveLength(2);
    expect(w.get('[data-test="pagination-page-2"]').attributes('aria-current')).toBe('page');
  });

  it('key-usage 响应 truncated=true ⇒ 用量列附近出现可见提示（文案是中文而不是键名）', async () => {
    const { w } = await mountPaged({
      users: [mkUser('alice')],
      keyUsage: { rows: [], truncated: true },
    });
    const notice = w.get('[data-test="key-usage-truncated"]');
    expect(notice.text()).toContain('用量数据不完整');
    expect(notice.text()).not.toContain('keyUsageTruncated');
  });

  it('搜索无命中 ⇒ 显示「没有匹配的用户」，不是「还没有用户，去建一个」（反向判据）', async () => {
    vi.useFakeTimers();
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (matchesUsersList(url)) {
        const u = new URL(url, 'http://x');
        const hit = u.searchParams.get('q') === 'alice';
        const items = hit ? [mkUser('alice')] : [];
        const total = items.length;
        return json(200, {
          items,
          pagination: { page: 1, page_size: 10, total, total_pages: total === 0 ? 0 : 1 },
        });
      }
      return json(200, { items: [], rows: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    // 初始无搜索且列表为空 ⇒ 才是「还没有用户」（创建入口在）。
    expect(w.text()).toContain('暂无用户');
    // total=0 ⇒ 不渲染页码条（空态下没有可翻的页）。
    expect(w.find('[data-test="users-pagination"]').exists()).toBe(false);

    await w.get('[data-test="user-search"]').setValue('zzz');
    await vi.advanceTimersByTimeAsync(350);
    await flushPromises();
    expect(w.text()).toContain('没有匹配的用户');
    expect(w.text()).not.toContain('暂无用户');
    w.unmount();
  });

  it('key-usage 未截断 ⇒ 不渲染该提示（反向判据）', async () => {
    const { w } = await mountPaged({ users: [mkUser('alice')], keyUsage: { rows: [], truncated: false } });
    expect(w.find('[data-test="key-usage-truncated"]').exists()).toBe(false);
  });

  it('挂载时 store 已有 usersQuery ⇒ 输入框初值就是它，且首请求带同一个 q 与 page=1', async () => {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    const admin = useAdminStore();
    // 上一轮搜索词活在 store 里（Pinia 状态跳路由存活）——若输入框是空串，就会出现
    // 「框里空着、列表却按旧词过滤」。
    admin.usersQuery = 'ali';
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (matchesUsersList(url)) {
        urls.push(url);
        return json(200, {
          items: [mkUser('alice')],
          pagination: { page: 1, page_size: 10, total: 1, total_pages: 1 },
        });
      }
      return json(200, { items: [], rows: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();

    expect((w.get('[data-test="user-search"]').element as HTMLInputElement).value).toBe('ali');
    expect(urls).toHaveLength(1);
    const u = new URL(urls[0]!, 'http://x');
    expect(u.searchParams.get('q')).toBe('ali');
    expect(u.searchParams.get('page')).toBe('1');
  });

  it('新建用户成功（新用户排在最后、不在第一页）⇒ 按新 login 搜索并回第 1 页，新用户在列表里可见', async () => {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    const urls: string[] = [];
    const NEW_LOGIN = 'zoe-new';
    const fullPage = Array.from({ length: 10 }, (_, i) => mkUser(`u${i}`, { email: 'ops@example.com', fde_name: 'alpha' }));
    const created = mkUser(NEW_LOGIN, { email: 'zoe@example.com', fde_name: 'alpha' });
    const createdBody = { id: created.id, login: NEW_LOGIN, display_name: NEW_LOGIN, role: 'fde', fde_name: 'alpha', status: 'active' };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url === '/api/admin/users' && method === 'POST') {
        return json(201, { user: createdBody, reactivated: false });
      }
      if (matchesUsersList(url)) {
        urls.push(url);
        // 总数 >10：不带 q 只回第一页（新建用户按 created_at ASC 排最后 ⇒ 不在这一页里）；
        // 带 q=新 login 才看得到它（服务端子串匹配）。
        const q = new URL(url, 'http://x').searchParams.get('q');
        const isHit = q === NEW_LOGIN;
        return json(200, {
          items: isHit ? [created] : fullPage,
          pagination: {
            page: Number(new URL(url, 'http://x').searchParams.get('page') ?? 1),
            page_size: 10,
            total: isHit ? 1 : 25,
            total_pages: isHit ? 1 : 3,
          },
        });
      }
      if (url.startsWith('/api/admin/git-hosts')) {
        return json(200, {
          items: [{ id: 'gh1', name: 'gitea', provider: 'gitea', base_url: 'https://g.example.com', admin_key: null, admin_key_configured: true, mode: 'minted', enabled: true }],
        });
      }
      if (url === '/api/admin/llm/providers') {
        return json(200, {
          items: [
            {
              id: 'pv', name: 'prov', base_url: 'https://llm.example.com/v1', enabled: true,
              models: [
                { id: 'm-text', provider_id: 'pv', model_id: 'mk', model_name: 'text-m', name: 'Text M', type: 'text', tool_calling: true, context_window: null, enabled: true },
              ],
            },
          ],
        });
      }
      return json(200, { items: [], rows: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    expect(w.findAll('[data-test="user-row"]')).toHaveLength(10);
    expect(w.text()).not.toContain(NEW_LOGIN);

    await w.get('[data-test="open-add-user"]').trigger('click');
    await flushPromises();
    const form = w.get('[data-test="add-user-form"]');
    const textInputs = form.findAll('input').filter((i) => i.attributes('type') !== 'checkbox');
    await textInputs[0]!.setValue(NEW_LOGIN); // login
    await textInputs[1]!.setValue(NEW_LOGIN); // display_name
    await form.get('#new-user-password').setValue('pw-12345678');
    await form.get('[data-test="user-email"]').setValue('zoe@example.com');
    await form.get('[data-test="user-fde-name"]').setValue('alpha');
    await form.get('[data-test="new-user-git-host"]').setValue('gh1');
    await form.get('[data-test="new-user-llm-provider"]').setValue('pv');
    await flushPromises();
    await form.get('[data-test="new-user-main-model"]').setValue('m-text');
    await flushPromises();
    await form.get('button[type="submit"]').trigger('submit');
    await flushPromises();

    // 新建后必须按新 login 重新查一次（否则新用户在 10 条之后，根本看不见），且回第 1 页。
    const qCalls = urls.filter((u) => new URL(u, 'http://x').searchParams.get('q') === NEW_LOGIN);
    expect(qCalls.length).toBeGreaterThanOrEqual(1);
    expect(new URL(qCalls[qCalls.length - 1]!, 'http://x').searchParams.get('page')).toBe('1');
    // 搜索框也切成新 login（与列表口径一致）
    expect((w.get('[data-test="user-search"]').element as HTMLInputElement).value).toBe(NEW_LOGIN);
    // 新用户那一行真的渲染出来了
    expect(w.findAll('[data-test="user-row"]')).toHaveLength(1);
    expect(w.text()).toContain(NEW_LOGIN);
  });
});

// ── issue #1213 评审返修：建号表单的 git host 选项加载失败不得静默 ──
describe('AdminUsersView git host 选项加载中 / 失败提示（评审返修）', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

  it('options 失败 ⇒ 错误行可见 + 点重试再发请求并恢复下拉选项', async () => {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    let fail = true;
    let optionCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/admin/git-hosts/options') {
        optionCalls += 1;
        if (fail) return json(500, { error: { code: 'internal', message: 'boom-options' } });
        return json(200, {
          items: [{ id: 'gh1', name: 'gitea-main', provider: 'gitea', enabled: true, mode: 'minted' }],
        });
      }
      if (matchesUsersList(url)) {
        return json(200, { items: [], pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 } });
      }
      return json(200, { items: [], rows: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    expect(optionCalls).toBe(1);

    await w.get('[data-test="open-add-user"]').trigger('click');
    await flushPromises();
    const form = w.get('[data-test="add-user-form"]');
    const errBox = form.get('[data-test="git-host-options-error"]');
    expect(errBox.text()).toContain('boom-options');
    expect(errBox.attributes('role')).toBe('alert');

    fail = false;
    await form.get('[data-test="retry-git-hosts"]').trigger('click');
    await flushPromises();
    expect(optionCalls).toBe(2);
    expect(form.find('[data-test="git-host-options-error"]').exists()).toBe(false);
    expect(form.get('[data-test="new-user-git-host"]').text()).toContain('gitea-main');
  });

  it('options 请求在途 ⇒ 建号表单显示 loading 状态而不是错误行', async () => {
    setLocale('zh-CN');
    const pinia = createPinia();
    setActivePinia(pinia);
    void useAdminStore();
    let release!: (r: Response) => void;
    const pending = new Promise<Response>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url === '/api/admin/git-hosts/options') return pending;
      if (matchesUsersList(url)) {
        return json(200, { items: [], pagination: { page: 1, page_size: 10, total: 0, total_pages: 0 } });
      }
      return json(200, { items: [], rows: [] });
    }));
    const w = mount(AdminUsersView, {
      global: {
        plugins: [pinia, i18n],
        stubs: { RouterLink: { template: '<a><slot /></a>' }, 'router-link': { template: '<a><slot /></a>' } },
      },
    });
    await flushPromises();
    await w.get('[data-test="open-add-user"]').trigger('click');
    await flushPromises();
    const form = w.get('[data-test="add-user-form"]');
    expect(form.find('[data-test="git-host-options-loading"]').exists()).toBe(true);
    expect(form.find('[data-test="git-host-options-error"]').exists()).toBe(false);
    release(json(200, { items: [] }));
    await flushPromises();
    expect(form.find('[data-test="git-host-options-loading"]').exists()).toBe(false);
  });
});
