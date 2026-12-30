// 通过 Gitea/GitLab 管理 API 为 FDE 建账号并铸最小范围的 Git token。
// 所有上游错误都只包含 provider 与 HTTP 状态，不透传响应体或凭据。
import crypto from 'node:crypto';

const DEFAULT_TIMEOUT_MS = 10_000;
const httpErrorResponses = new WeakMap();

export class GitMintError extends Error {
  // issue #1031 第 4 片（管理面双语）：新增可选 `en` 英文对（同 AdminError/GitCredentialError 口径）。
  // `super(message)` 仍传中文原文；http.js 没有 GitMintError 分支，本类的文案现在只经 provisioner/offboarding
  // 进 `last_error`（给人读的），`en` 先把英文腿存下来，出口接 pickMessage 时不用回头改文案。
  constructor(code, message, { httpStatus = 502, en } = {}) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.en = en;
  }
}

function inputBase(baseUrl, adminKey, login) {
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new GitMintError('git_host_invalid', 'Git 主机 base_url 不合法', { httpStatus: 400, en: 'git host base_url is invalid' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password
      || parsed.search || parsed.hash) {
    throw new GitMintError('git_host_invalid', 'Git 主机 base_url 不合法', { httpStatus: 400, en: 'git host base_url is invalid' });
  }
  if (typeof adminKey !== 'string' || adminKey.trim() === '') {
    throw new GitMintError('git_admin_key_missing', 'Git 主机管理员密钥尚未配置', { httpStatus: 400, en: 'git host admin key is not configured' });
  }
  if (typeof login !== 'string' || login.trim() === '' || login.length > 255
      || /[\u0000-\u001f\u007f]/.test(login)) {
    throw new GitMintError('git_login_invalid', '远端登录名不合法', { httpStatus: 400, en: 'remote login is invalid' });
  }
  return parsed.href.replace(/\/+$/, '');
}

function apiUrl(base, path) {
  return `${base}${path}`;
}

async function requestJson({ fetchImpl, timeoutMs, provider, url, method, headers, body }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const response = await fetchImpl(url, {
      method,
      headers: { accept: 'application/json', ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = {};
    if (text !== '') {
      try {
        data = JSON.parse(text);
      } catch {
        if (response.ok) {
          throw new GitMintError('git_host_invalid_response', `${provider} API 返回了不合法的 JSON`, { en: `${provider} API returned invalid JSON` });
        }
      }
    }
    if (!response.ok) {
      const error = new GitMintError('git_host_request_failed', `${provider} API 请求失败（HTTP ${response.status}）`, { en: `${provider} API request failed (HTTP ${response.status})` });
      httpErrorResponses.set(error, { status: response.status, data });
      throw error;
    }
    return data;
  } catch (err) {
    if (err instanceof GitMintError) throw err;
    if (controller.signal.aborted || err?.name === 'AbortError') {
      throw new GitMintError('git_host_timeout', `${provider} API 请求超时`, { en: `${provider} API request timed out` });
    }
    throw new GitMintError('git_host_unreachable', `${provider} API 请求失败`, { en: `${provider} API request failed` });
  } finally {
    clearTimeout(timer);
  }
}

function tokenResult(provider, data) {
  const tokenRef = data?.id ?? data?.token_id;
  const tokenPlaintext = provider === 'gitea' ? (data?.sha1 ?? data?.token) : data?.token;
  if ((typeof tokenRef !== 'string' && typeof tokenRef !== 'number')
      || typeof tokenPlaintext !== 'string' || tokenPlaintext.length === 0) {
    throw new GitMintError('git_host_invalid_response', `${provider} API 未返回令牌详情`, { en: `${provider} API omitted token details` });
  }
  return { tokenRef: String(tokenRef), tokenPlaintext };
}

function randomPassword() {
  return crypto.randomBytes(32).toString('base64url');
}

function isGiteaUserExistsError(error) {
  const response = httpErrorResponses.get(error);
  if (!response || ![409, 422].includes(response.status)) return false;
  const messages = [];
  const collectStrings = (value) => {
    if (typeof value === 'string') messages.push(value);
    else if (Array.isArray(value)) value.forEach(collectStrings);
    else if (value && typeof value === 'object') Object.values(value).forEach(collectStrings);
  };
  collectStrings(response.data);
  return messages.some((message) => (
    /\balready\b.{0,40}\b(?:exist(?:s|ed)?|taken|registered|in\s+use)\b/i.test(message)
    || /\b(?:user|username|login(?:_name|\s+name)?)\b.{0,40}\b(?:exists?|already\s+(?:taken|registered))\b/i.test(message)
  ));
}

function giteaExistingUser(data) {
  if ((typeof data?.id !== 'number' && typeof data?.id !== 'string')
      || typeof data?.login !== 'string' || data.login === ''
      || typeof data?.login_name !== 'string'
      || typeof data?.source_id !== 'number') {
    throw new GitMintError('git_host_invalid_response', 'gitea API 未返回用户详情', { en: 'gitea API omitted user details' });
  }
  // #148 real-host repro (Gitea 1.27.2): POST /admin/users without login_name
  // returns login_name: ""; PATCH /admin/users/{login} requires a non-empty LoginName
  // (422 [LoginName]: Required), so fall back to the username.
  const loginName = data.login_name.trim() ? data.login_name : data.login;
  // #996 ownership signal: minted accounts always carry a synthetic
  // station-<24hex>@users.invalid email and are never site admins. The same GET
  // already returns these, so surface them for the ownership gate in mintGitea.
  return {
    login: data.login,
    loginName,
    sourceId: data.source_id,
    email: typeof data.email === 'string' ? data.email : '',
    isAdmin: data.is_admin === true,
  };
}

async function revokePlatformGiteaTokens({
  base, login, password, previousTokenRef, sweepStationTokens = false, fetchImpl, timeoutMs,
}) {
  const userAuthorization = `Basic ${Buffer.from(`${login}:${password}`).toString('base64')}`;
  const tokens = await requestJson({
    fetchImpl,
    timeoutMs,
    provider: 'gitea',
    url: apiUrl(base, `/api/v1/users/${encodeURIComponent(login)}/tokens`),
    method: 'GET',
    headers: { authorization: userAuthorization },
  });
  if (!Array.isArray(tokens)) {
    throw new GitMintError('git_host_invalid_response', 'gitea API 返回了不合法的令牌列表', { en: 'gitea API returned invalid token list' });
  }

  // Two deletion sources, resolved to names first (Gitea's DELETE addresses tokens by name):
  //   (a) always (when present) the single token whose id == previousTokenRef, i.e. the one the
  //       local ledger still references; and
  //   (b) ONLY when sweepStationTokens is set, every remaining erix-station-* token. The caller
  //       sets that flag only after #996's ownership gate has PROVEN the account is platform-
  //       minted, so any erix-station-* token on it is platform's own and must not be left live:
  //       #148 confirms old tokens revive once prohibit_login=false. When the gate has not passed
  //       mintGitea throws earlier, so this function is never reached and issues zero writes.
  const toDelete = [];
  const hasPrevious = previousTokenRef !== undefined && previousTokenRef !== null
    && String(previousTokenRef) !== '';
  if (hasPrevious) {
    const target = tokens.find((token) => String(token?.id) === String(previousTokenRef));
    if (target && typeof target.name === 'string' && target.name !== '') toDelete.push(target.name);
  }
  if (sweepStationTokens) {
    for (const token of tokens) {
      if (typeof token?.name === 'string' && token.name.startsWith('erix-station-')
          && !toDelete.includes(token.name)) {
        toDelete.push(token.name);
      }
    }
  }
  for (const name of toDelete) {
    await requestJson({
      fetchImpl,
      timeoutMs,
      provider: 'gitea',
      url: apiUrl(base, `/api/v1/users/${encodeURIComponent(login)}/tokens/${encodeURIComponent(name)}`),
      method: 'DELETE',
      headers: { authorization: userAuthorization },
    });
  }
}

async function mintGitea({
  baseUrl, adminKey, login, previousTokenRef, locallyRegistered = false, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const base = inputBase(baseUrl, adminKey, login);
  const password = randomPassword();
  const authorization = `token ${adminKey}`;
  let created = false;
  let remoteLogin = login;
  try {
    let user;
    try {
      user = await requestJson({
        fetchImpl,
        timeoutMs,
        provider: 'gitea',
        url: apiUrl(base, '/api/v1/admin/users'),
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: {
          username: login,
          email: `station-${crypto.randomBytes(12).toString('hex')}@users.invalid`,
          password,
          must_change_password: false,
          send_notify: false,
        },
      });
      created = true;
      remoteLogin = user?.login ?? user?.username ?? login;
    } catch (err) {
      if (!isGiteaUserExistsError(err)) throw err;
      const existing = giteaExistingUser(await requestJson({
        fetchImpl,
        timeoutMs,
        provider: 'gitea',
        url: apiUrl(base, `/api/v1/users/${encodeURIComponent(login)}`),
        method: 'GET',
        headers: { authorization },
      }));
      remoteLogin = existing.login;

      // #996: a name collision only proves the login is TAKEN, not that the platform minted it.
      // Before any write, confirm ownership. Fail-closed on all three gates, with ZERO write
      // requests (no PATCH / no DELETE / no POST tokens) so a real person's account is never
      // password-reset or token-stripped by a stray collision:
      //   1. the local ledger must actually own this login (fde_git_accounts.remote_login),
      //   2. the account must not be a site admin,
      //   3. its email must be the synthetic platform mint marker (legacy-pollution backstop).
      const platformOwned = locallyRegistered === true
        && existing.isAdmin !== true
        && /^station-[0-9a-f]{24}@users\.invalid$/.test(existing.email);
      if (!platformOwned) {
        // issue #1086 评审必修④：原先把中文与英文**拼在同一条 `message`** 里（两种语言都半吊子）。
        // 拆成中文 `message` + `en` 两条腿；码与 httpStatus 一字不动。
        throw new GitMintError('git_login_not_platform_owned',
          '该 Git 登录名已被一个并非平台代铸的账号占用，无法安全改密或撤销其 token；请改用 per_fde_pat 提供自有 PAT',
          {
            httpStatus: 409,
            en: 'this Git login is occupied by an account the platform did not mint, so its password cannot be reset and its tokens cannot be revoked safely; provide your own PAT via per_fde_pat',
          });
      }

      // Gitea has no admin endpoint to mint another user's token; its user token endpoint
      // requires that user's password, and exchanging an existing token returns 401.
      // In minted mode, holding the Gitea admin key therefore permits password resets
      // for platform-managed accounts; this is an inherent, expected capability.
      await requestJson({
        fetchImpl,
        timeoutMs,
        provider: 'gitea',
        url: apiUrl(base, `/api/v1/admin/users/${encodeURIComponent(remoteLogin)}`),
        method: 'PATCH',
        headers: { authorization, 'content-type': 'application/json' },
        // Gitea rejects PATCH without login_name and source_id; login_name has already
        // fallen back to the username if GET returned an empty or whitespace-only value.
        body: {
          login_name: existing.loginName,
          source_id: existing.sourceId,
          password,
          must_change_password: false,
          // Offboarding policy (#110) disables rather than deletes Gitea users.
          // Real Gitea 1.27.2 repro showed Basic auth then returns 401, so a later
          // same-login reprovision must explicitly re-enable before minting.
          prohibit_login: false,
        },
      });

      // Gitea 1.27.2 repro: old tokens become valid again after prohibit_login=false.
      // Its token DELETE endpoint addresses tokens by name (not id) and needs Basic auth,
      // so list/revoke platform tokens with the password just reset above before minting.
      // sweepStationTokens=true is safe here ONLY because the ownership gate above has already
      // proven this is a platform-minted account (#996), so every erix-station-* token on it is
      // platform's own and must not survive to revive (#148); the token_ref row is always removed.
      await revokePlatformGiteaTokens({
        base,
        login: remoteLogin,
        password,
        previousTokenRef,
        sweepStationTokens: true,
        fetchImpl,
        timeoutMs,
      });
    }

    const token = await requestJson({
      fetchImpl,
      timeoutMs,
      provider: 'gitea',
      url: apiUrl(base, `/api/v1/users/${encodeURIComponent(remoteLogin)}/tokens`),
      method: 'POST',
      headers: {
        authorization: `Basic ${Buffer.from(`${remoteLogin}:${password}`).toString('base64')}`,
        'content-type': 'application/json',
      },
      // #148 real-host acceptance (Gitea 1.27.2, worker UID 1002, delivered tea
      // config): tea pulls create failed with "token does not have at least one of
      // required scope(s), required=[read:issue], token scope=write:repository,write:user".
      // `read:issue` supports PR/issue reads and PR creation; both read:issue and
      // write:issue variants created a PR in acceptance, so grant the minimum read
      // scope for that. write:issue is granted so the FDE can create/reply to/close
      // issues (write operations on issues require it). write:user allows repo
      // creation under the FDE account; write:repository allows repository access
      // and push. `--owner <org>` instead requires write:organization, intentionally
      // not granted pending a decision.
      body: {
        name: `erix-station-${crypto.randomBytes(8).toString('hex')}`,
        scopes: ['write:user', 'write:repository', 'read:issue', 'write:issue'],
      },
    });
    const { tokenRef, tokenPlaintext } = tokenResult('gitea', token);
    return { remoteLogin, tokenRef, tokenPlaintext };
  } catch (err) {
    if (created) {
      // #148 real-host acceptance confirms offboarding leaves upstream Gitea accounts.
      // Never delete a reused account if resetting it or minting its token fails.
      await requestJson({
        fetchImpl,
        timeoutMs,
        provider: 'gitea',
        url: apiUrl(base, `/api/v1/admin/users/${encodeURIComponent(remoteLogin)}`),
        method: 'DELETE',
        headers: { authorization },
      }).catch(() => {});
    }
    if (created && !(err instanceof GitMintError)) {
      // No upstream exception text is surfaced because it may contain request credentials.
      throw new GitMintError('git_host_unreachable', 'gitea API 请求失败', { en: 'gitea API request failed' });
    }
    throw err;
  }
}

async function mintGitlab({ baseUrl, adminKey, login, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const base = inputBase(baseUrl, adminKey, login);
  const password = randomPassword();
  const headers = { 'private-token': adminKey, 'content-type': 'application/json' };
  let userId = null;
  try {
    const user = await requestJson({
      fetchImpl,
      timeoutMs,
      provider: 'gitlab',
      url: apiUrl(base, '/api/v4/users'),
      method: 'POST',
      headers,
      body: {
        username: login,
        name: login,
        email: `station-${crypto.randomBytes(12).toString('hex')}@users.invalid`,
        password,
        skip_confirmation: true,
      },
    });
    userId = user?.id;
    if (typeof userId !== 'number' && typeof userId !== 'string') {
      throw new GitMintError('git_host_invalid_response', 'gitlab API 未返回用户 id', { en: 'gitlab API omitted user id' });
    }
    const token = await requestJson({
      fetchImpl,
      timeoutMs,
      provider: 'gitlab',
      url: apiUrl(base, `/api/v4/users/${encodeURIComponent(userId)}/impersonation_tokens`),
      method: 'POST',
      headers,
      body: {
        name: `erix-station-${crypto.randomBytes(8).toString('hex')}`,
        // glab repo create creates a project, but GitLab's CLI docs do not state its
        // minimum scope. write_repository supports Git-over-HTTP only, not API auth;
        // `api` is the documented API read/write scope. Do not treat this token as
        // sufficient for API-based project creation; leave unchanged pending a decision.
        scopes: ['write_repository'],
      },
    });
    const { tokenRef, tokenPlaintext } = tokenResult('gitlab', token);
    return { remoteLogin: user?.username ?? login, tokenRef, tokenPlaintext };
  } catch (err) {
    if (userId !== null) {
      await requestJson({
        fetchImpl,
        timeoutMs,
        provider: 'gitlab',
        url: apiUrl(base, `/api/v4/users/${encodeURIComponent(userId)}`),
        method: 'DELETE',
        headers: { 'private-token': adminKey },
      }).catch(() => {});
    }
    throw err;
  }
}

export async function mintGiteaAccount(options = {}) {
  return mintGitea(options);
}

export async function disableGiteaAccount({
  baseUrl, adminKey, login, fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const base = inputBase(baseUrl, adminKey, login);
  const authorization = `token ${adminKey}`;
  let existing;
  try {
    existing = giteaExistingUser(await requestJson({
      fetchImpl,
      timeoutMs,
      provider: 'gitea',
      url: apiUrl(base, `/api/v1/users/${encodeURIComponent(login)}`),
      method: 'GET',
      headers: { authorization },
    }));
  } catch (err) {
    if (httpErrorResponses.get(err)?.status === 404) return { disabled: false, reason: 'absent' };
    throw err;
  }

  // #996: offboarding must not strip a real person's login either. A legacy reuse could have
  // registered a human account, so before prohibiting, re-check the same platform-mint markers:
  // a site admin or a non-station email means this account is not platform-owned -> skip the
  // PATCH entirely (no upstream write) rather than disable someone's real login.
  if (existing.isAdmin === true || !/^station-[0-9a-f]{24}@users\.invalid$/.test(existing.email)) {
    return { disabled: false, reason: 'not_platform_owned' };
  }

  await requestJson({
    fetchImpl,
    timeoutMs,
    provider: 'gitea',
    url: apiUrl(base, `/api/v1/admin/users/${encodeURIComponent(existing.login)}`),
    method: 'PATCH',
    headers: { authorization, 'content-type': 'application/json' },
    body: {
      login_name: existing.loginName,
      source_id: existing.sourceId,
      prohibit_login: true,
      must_change_password: false,
    },
  });
  return { disabled: true, reason: 'prohibited' };
}

export async function mintGitlabAccount(options = {}) {
  return mintGitlab(options);
}

export async function mintGitAccount({ provider, mode, ...options } = {}) {
  if (mode !== 'minted' || !['gitea', 'gitlab'].includes(provider)) {
    throw new GitMintError('mint_unsupported', `不支持为 ${provider ?? 'unknown'}（${mode ?? 'unknown'}）铸造平台令牌`, {
      httpStatus: 400,
      en: `platform token minting is unsupported for ${provider ?? 'unknown'} (${mode ?? 'unknown'})`,
    });
  }
  return provider === 'gitea' ? mintGiteaAccount(options) : mintGitlabAccount(options);
}
