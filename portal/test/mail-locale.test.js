// issue #1031 第 1 片：邮件只发**一种**语言（取消 2026-11-10 起的中英双语合发）。
//
// 判据两层：
//   ① 裁决函数 `resolveMailLocale`（`locale.js`）：**账号 locale 是权威**（同一人跨设备收到同一种
//     语言的信），只有从没设过（NULL）才退化成一次请求谈判（`locale` cookie → `Accept-Language` →
//     `DEFAULT_LOCALE`）。钉法是「账号与请求故意相反」——同向的夹具打不红「谁优先」。
//   ② 模板表（`http.js#emailCodeMessage` / `mail-settings.js#buildTestMessage`）：单语必须**干净**——
//     中文版里不许漂一句英文，英文版里不许残留汉字（这正是双语合发被推翻的原因：混排难看且难维护）。
//
// 隔离约定（docs/testing.md §2.1）：全是纯函数，不建 server、不碰 DB / SMTP。

import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LOCALE, resolveMailLocale } from '../src/locale.js';
import { emailCodeMessage } from '../src/http.js';
import { buildTestMessage } from '../src/mail-settings.js';

/** 汉字（含中日韩共用表意文字）：英文版正文里出现任何一个就算混排。 */
const HAN = /[\p{Script=Han}]/u;

function reqWithCookie(locale) {
  return { headers: { cookie: `locale=${locale}` } };
}

// ---------------------------------------------------------------------------
// ① resolveMailLocale：账号优先于请求
// ---------------------------------------------------------------------------

test('#1031① 账号 locale=en ⇒ 发英文，即使本次请求说的是中文（cookie + Accept-Language 双保险）', () => {
  const req = { headers: { cookie: 'locale=zh-CN', 'accept-language': 'zh-CN,zh;q=0.9,en;q=0.5' } };
  assert.equal(resolveMailLocale({ userLocale: 'en', req }), 'en', '账号设过就不该看请求');
});

test('#1031① 账号 locale=zh-CN ⇒ 发中文，即使本次请求要英文', () => {
  assert.equal(resolveMailLocale({ userLocale: 'zh-CN', req: reqWithCookie('en') }), 'zh-CN');
  assert.equal(
    resolveMailLocale({ userLocale: 'zh-CN', req: { headers: { 'accept-language': 'en-US,en;q=1' } } }),
    'zh-CN',
    'Accept-Language 也不能翻账号的牌',
  );
});

test('#1031① 账号 locale=null ⇒ 才轮到请求：Cookie: locale=en ⇒ en', () => {
  assert.equal(resolveMailLocale({ userLocale: null, req: reqWithCookie('en') }), 'en');
  // 「从没设过」的另一种形状：这一列根本不在对象上 / 空白串 ⇒ 同样看请求。
  assert.equal(resolveMailLocale({ req: reqWithCookie('en') }), 'en', '缺 userLocale 等同 null');
  assert.equal(resolveMailLocale({ userLocale: '', req: reqWithCookie('en') }), 'en', '空串等同没设过');
  assert.equal(resolveMailLocale({ userLocale: '   ', req: reqWithCookie('en') }), 'en', '纯空白等同没设过');
});

test('#1031① 非空但不支持的值（脏 locale）⇒ 落 DEFAULT_LOCALE，**不**拿请求顶替', () => {
  // 评审返修：迁楚 0048 刻意不给 DB CHECK，手工 UPDATE 能把 `fr` 写进库。
  // 「设错了」不等于「没设过」——跟着浏览器语言跑等于把数据损坏包装成用户偏好。
  assert.equal(resolveMailLocale({ userLocale: 'fr', req: reqWithCookie('en') }), DEFAULT_LOCALE);
  assert.equal(resolveMailLocale({ userLocale: 'zh', req: reqWithCookie('en') }), DEFAULT_LOCALE,
    '`zh` 不在白名单（写侧会归一成 zh-CN）⇒ 库里的 `zh` 是脏值，不是偏好');
  assert.equal(resolveMailLocale({ userLocale: 42, req: reqWithCookie('en') }), DEFAULT_LOCALE);
});

test('#1031① 账号 locale=null 且无 req ⇒ 落回 DEFAULT_LOCALE（zh-CN）', () => {
  assert.equal(resolveMailLocale({ userLocale: null }), 'zh-CN');
  assert.equal(resolveMailLocale({ userLocale: null, req: null }), DEFAULT_LOCALE);
  assert.equal(resolveMailLocale(), DEFAULT_LOCALE, '无参调用也不许抛');
  assert.equal(resolveMailLocale({ userLocale: 42, req: { headers: 'nonsense' } }), DEFAULT_LOCALE);
});

// ---------------------------------------------------------------------------
// ② 验证码邮件：单语模板表
// ---------------------------------------------------------------------------

test('#1031② 验证码邮件 zh-CN ⇒ 正文里一个英文句子都没有', () => {
  const mail = emailCodeMessage('246810', 600, 'zh-CN');
  assert.ok(!mail.text.includes('Your sign-in verification code'), `英文正文行残留：${mail.text}`);
  assert.ok(!mail.text.includes("If you didn't try to sign in"), `英文提示行残留：${mail.text}`);
  assert.ok(HAN.test(mail.text), '中文版正文当然要有汉字');
  // 结构判据：连续三个英文单词 = 一句英文。允许出现的 ASCII 只有验证码数字与分钟数。
  assert.ok(!/[A-Za-z]{2,}\s+[A-Za-z]{2,}\s+[A-Za-z]{2,}/.test(mail.text), `正文里漂着英文句子：${mail.text}`);
  assert.ok(mail.subject.includes('登录验证码'));
  assert.ok(!/verification code/i.test(mail.subject), `主题里不该再夹英文：${mail.subject}`);
});

test('#1031② 验证码邮件 en ⇒ 正文里一个汉字都没有', () => {
  const mail = emailCodeMessage('135790', 600, 'en');
  assert.ok(!mail.text.includes('你的登录验证码'), `中文正文行残留：${mail.text}`);
  assert.ok(!mail.text.includes('如非本人操作'), `中文提示行残留：${mail.text}`);
  assert.ok(!HAN.test(mail.text), `英文版残留汉字：${mail.text}`);
  assert.ok(!HAN.test(mail.subject), `英文版主题残留汉字：${mail.subject}`);
  assert.ok(mail.text.includes('Your sign-in verification code is 135790.'), mail.text);
});

test('#1031② 两个语言的 subject 不同（不再共用「A / B」那一条）', () => {
  const zh = emailCodeMessage('111111', 600, 'zh-CN');
  const en = emailCodeMessage('111111', 600, 'en');
  assert.notEqual(zh.subject, en.subject);
  assert.ok(!zh.subject.includes(' / ') && !en.subject.includes(' / '), '主题不再是双语拼接式');
});

test('#1031② 有效期分钟数从 ttlSeconds 现算（600s ⇒ 10 分钟，不写死）', () => {
  const zh = emailCodeMessage('222222', 600, 'zh-CN');
  const en = emailCodeMessage('222222', 600, 'en');
  assert.ok(zh.text.includes('10'), `中文版缺分钟数：${zh.text}`);
  assert.ok(zh.text.includes('10 分钟内有效'), zh.text);
  assert.ok(en.text.includes('10'), `英文版缺分钟数：${en.text}`);
  assert.ok(en.text.includes('valid for 10 minutes'), en.text);
  // 换一个 TTL ⇒ 分钟数跟着变（写死 10 的实现在这里会红）。
  assert.ok(emailCodeMessage('333333', 120, 'zh-CN').text.includes('2 分钟内有效'));
  assert.ok(emailCodeMessage('333333', 120, 'en').text.includes('valid for 2 minutes'));
});

test('#1031② 明文码只出现在返回的字符串里；未知 locale 落回 DEFAULT_LOCALE', () => {
  const mail = emailCodeMessage('444444', 600, 'fr');
  assert.deepEqual(mail, emailCodeMessage('444444', 600, DEFAULT_LOCALE), '表外的语言 = 缺省语言');
  assert.deepEqual(emailCodeMessage('444444', 600), emailCodeMessage('444444', 600, 'zh-CN'), '缺省参数同口径');
  assert.ok(mail.text.includes('444444'), '正文带明文码（审计/日志不许取这个返回值，行为不变）');
});

// ---------------------------------------------------------------------------
// ③ 测试信：单语模板表
// ---------------------------------------------------------------------------

test('#1031③ buildTestMessage locale=en ⇒ 正文不含汉字（时间戳行也只有英文）', () => {
  const at = '2026-12-11T02:03:04.567Z';
  const mail = buildTestMessage({ to: 'ops@example.com', at, locale: 'en' });
  assert.equal(mail.to, 'ops@example.com');
  assert.ok(!HAN.test(mail.text), `英文版残留汉字：${mail.text}`);
  assert.ok(!HAN.test(mail.subject), `英文版主题残留汉字：${mail.subject}`);
  assert.ok(mail.text.includes(at), '时间戳照旧写进正文');
  assert.ok(mail.text.includes('Sent at:'), `时间戳行要是英文标签：${mail.text}`);
  assert.ok(mail.text.includes('ops@example.com'), '收件人写在正文里');
});

test('#1031③ buildTestMessage locale=zh-CN ⇒ 正文不含英文句子', () => {
  const at = '2026-12-11T02:03:04.567Z';
  const mail = buildTestMessage({ to: 'ops@example.com', at, locale: 'zh-CN' });
  assert.ok(!/test email/i.test(mail.text), `英文版正文句残留：${mail.text}`);
  assert.ok(!/Sent at/.test(mail.text), `英文时间戳标签残留：${mail.text}`);
  assert.ok(!/no action is needed/i.test(mail.text), `英文提示残留：${mail.text}`);
  assert.ok(mail.text.includes('发送时间：'), '时间戳行是中文标签');
  assert.ok(mail.text.includes(at));
  assert.ok(!/mail channel test/i.test(mail.subject), `主题不再双语拼接：${mail.subject}`);
  // 中文版只允许固有名词（产品名 FDE Station、协议名 SMTP），不许出现成句的英文。
  assert.ok(!/This is a\b/i.test(mail.text), mail.text);
});

test('#1031③ buildTestMessage 表外的 locale 落回中文（不抛）', () => {
  assert.deepEqual(
    buildTestMessage({ to: 'a@b.co', at: '2026-12-11T00:00:00.000Z', locale: 'de' }),
    buildTestMessage({ to: 'a@b.co', at: '2026-12-11T00:00:00.000Z', locale: 'zh-CN' }),
  );
});
