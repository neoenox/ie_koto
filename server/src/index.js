/**
 * いえこと の同期サーバー。opの出し入れは2本（docs/SYNC_DESIGN.md §3）に、
 * 世帯の始末とメンバー一覧・移行を扱う。
 *
 *   GET  /ops?household=<id>&since=<cursor>   増分をもらう
 *   POST /ops                                 自分の op を送る
 *   DELETE /ops?household=<id>                世帯を消す（opと世帯の行。端末の記録は残る）
 *   POST /household/rotate                   トークンを作り直す
 *   GET  /healthz                            死活確認（認証不要・DBに触らない）
 *
 * どれも `Authorization: Bearer <世帯トークン>` が要る。
 * 世帯の行は最初のアクセスで作られる（そのとき提示されたトークンが、その世帯の鍵になる）。
 *
 * 突き合わせの中身は端末側（lib/sync/log.dart）が決める。ここは預かって順に返すだけ。
 */
import {
  MAX_OPS_PER_POST,
  clampLimit,
  deleteHousehold,
  ensureHousehold,
  hashToken,
  pullOps,
  pushOps,
  rotateToken,
} from './ops.js';

/** 世帯idは招待リンクに埋め込む乱数。推測されない長さを必須にする。 */
const HOUSEHOLD_ID = /^[A-Za-z0-9_-]{16,64}$/;

/** 32バイトの乱数なら base64url で 43 文字。短すぎるものは鍵として認めない。 */
const MIN_TOKEN_LENGTH = 32;

/** op_id は「端末id:論理時計」。論理時計は 1 以上。 */
const OP_KIND = /^[a-z_]{1,32}$/;

const MAX_BODY_BYTES = 1024 * 1024;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    // 監視・死活確認用。DBに触らず、認証も要らない（秘密を渡さない）。
    if (url.pathname === '/healthz') {
      if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405, cors);
      return json({ ok: true }, 200, { ...cors, 'cache-control': 'no-store' });
    }
    if (url.pathname !== '/ops' && url.pathname !== '/household/rotate' && url.pathname !== '/household/share' &&
        url.pathname !== '/household/members/migrate' && url.pathname !== '/household/members' &&
        url.pathname !== '/household/members/merge' && url.pathname !== '/household/members/remove') {
      return json({ error: 'not_found' }, 404, cors);
    }

    try {
      if (url.pathname === '/household/rotate') {
        if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
        return await handleRotate(request, env, cors);
      }
      if (url.pathname === '/household/members/migrate') {
        if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
        return await handleMemberMigration(request, env, cors);
      }
      if (url.pathname === '/household/members') {
        if (request.method === 'GET') return await handleGetMembers(request, env, url, cors);
        if (request.method === 'POST') return await handleSaveMember(request, env, cors);
        return json({ error: 'method_not_allowed' }, 405, cors);
      }
      if (url.pathname === '/household/members/merge') {
        if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
        return await handleMergeMembers(request, env, cors);
      }
      if (url.pathname === '/household/members/remove') {
        if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
        return await handleRemoveMember(request, env, cors);
      }
      if (url.pathname === '/household/share') {
        if (request.method !== 'POST') return json({ error: 'method_not_allowed' }, 405, cors);
        return await handleCreateShare(request, env, cors);
      }
      if (request.method === 'GET') return await handlePull(request, env, url, cors);
      if (request.method === 'POST') return await handlePush(request, env, cors);
      if (request.method === 'DELETE') return await handleDelete(request, env, url, cors);
      return json({ error: 'method_not_allowed' }, 405, cors);
    } catch (error) {
      console.error(error && error.stack ? error.stack : error);
      return json({ error: 'internal' }, 500, cors);
    }
  },
};

/** Upgrade fixed legacy ids once; the resulting aliases are shared by the household. */
async function handleMemberMigration(request, env, cors) {
  const token = bearerToken(request);
  const raw = await readJson(request);
  if (!token) return json({ error: 'unauthorized' }, 401, cors);
  if (!raw || typeof raw.household !== 'string' || !HOUSEHOLD_ID.test(raw.household)) {
    return json({ error: 'bad_household' }, 400, cors);
  }
  const candidates = Array.isArray(raw.legacyMembers) ? raw.legacyMembers : [];
  if (candidates.length > 8 || candidates.some((m) => !m || !['me', 'partner'].includes(m.id) ||
      typeof m.name !== 'string' || !m.name.trim() || m.name.length > 80)) {
    return json({ error: 'bad_members' }, 400, cors);
  }
  const db = env.DB;
  const household = raw.household;
  const now = new Date().toISOString();
  if (!await ensureHousehold(db, household, await hashToken(token), now)) {
    return json({ error: 'unauthorized' }, 401, cors);
  }
  for (const legacyId of ['me', 'partner']) {
    const old = await db.prepare('SELECT display_name FROM members WHERE household_id = ? AND member_id = ?')
      .bind(household, legacyId).first();
    const candidate = candidates.find((m) => m.id === legacyId);
    const name = old?.display_name || candidate?.name.trim() || (legacyId === 'me' ? '自分' : 'パートナー');
    const proposed = 'mem_' + crypto.randomUUID().replaceAll('-', '');
    await db.prepare('INSERT OR IGNORE INTO member_aliases (household_id, legacy_id, member_id) VALUES (?, ?, ?)')
      .bind(household, legacyId, proposed).run();
    const alias = await db.prepare('SELECT member_id FROM member_aliases WHERE household_id = ? AND legacy_id = ?')
      .bind(household, legacyId).first();
    await db.prepare('INSERT OR IGNORE INTO members (household_id, member_id, display_name) VALUES (?, ?, ?)')
      .bind(household, alias.member_id, name).run();
    await db.prepare('DELETE FROM members WHERE household_id = ? AND member_id = ?')
      .bind(household, legacyId).run();
  }
  return await memberDirectory(db, household, cors);
}

async function handleGetMembers(request, env, url, cors) {
  const token = bearerToken(request);
  const household = url.searchParams.get('household') ?? '';
  if (!token) return json({ error: 'unauthorized' }, 401, cors);
  if (!HOUSEHOLD_ID.test(household)) return json({ error: 'bad_household' }, 400, cors);
  if (!await ensureHousehold(env.DB, household, await hashToken(token), new Date().toISOString())) {
    return json({ error: 'unauthorized' }, 401, cors);
  }
  return await memberDirectory(env.DB, household, cors);
}

async function handleSaveMember(request, env, cors) {
  const token = bearerToken(request);
  const raw = await readJson(request);
  if (!token) return json({ error: 'unauthorized' }, 401, cors);
  if (!raw || typeof raw.household !== 'string' || !HOUSEHOLD_ID.test(raw.household) ||
      typeof raw.id !== 'string' || !/^mem_[A-Za-z0-9_-]{16,48}$/.test(raw.id) ||
      typeof raw.name !== 'string' || !raw.name.trim() || raw.name.trim().length > 80) {
    return json({ error: 'bad_member' }, 400, cors);
  }
  const db = env.DB;
  if (!await ensureHousehold(db, raw.household, await hashToken(token), new Date().toISOString())) {
    return json({ error: 'unauthorized' }, 401, cors);
  }
  await db.prepare('INSERT INTO members (household_id, member_id, display_name) VALUES (?, ?, ?) ON CONFLICT(household_id, member_id) DO UPDATE SET display_name = excluded.display_name')
    .bind(raw.household, raw.id, raw.name.trim()).run();
  return json({ id: raw.id, name: raw.name.trim() }, 200, cors);
}

/** 重複した人をまとめる。旧IDは対応表に残し、旧行だけ消す（履歴の見え方は対応表で保つ）。 */
async function handleMergeMembers(request, env, cors) {
  const token = bearerToken(request);
  const raw = await readJson(request);
  if (!token) return json({ error: 'unauthorized' }, 401, cors);
  if (!raw || typeof raw.household !== 'string' || !HOUSEHOLD_ID.test(raw.household) ||
      typeof raw.from !== 'string' || typeof raw.into !== 'string' ||
      raw.from === raw.into || !isMemberId(raw.from) || !isMemberId(raw.into)) {
    return json({ error: 'bad_member' }, 400, cors);
  }
  const db = env.DB;
  if (!await ensureHousehold(db, raw.household, await hashToken(token), new Date().toISOString())) {
    return json({ error: 'unauthorized' }, 401, cors);
  }
  const fromRow = await db.prepare('SELECT member_id FROM members WHERE household_id = ? AND member_id = ?')
    .bind(raw.household, raw.from).first();
  const intoRow = await db.prepare('SELECT member_id FROM members WHERE household_id = ? AND member_id = ?')
    .bind(raw.household, raw.into).first();
  if (!fromRow || !intoRow) return json({ error: 'unknown_member' }, 400, cors);
  await db.prepare('INSERT OR IGNORE INTO member_aliases (household_id, legacy_id, member_id) VALUES (?, ?, ?)')
    .bind(raw.household, raw.from, raw.into).run();
  await db.prepare('DELETE FROM members WHERE household_id = ? AND member_id = ?')
    .bind(raw.household, raw.from).run();
  return await memberDirectory(db, raw.household, cors);
}

/** 使っていない人を名簿から外す。対応表は残す（履歴の見え方を保つ）。 */
async function handleRemoveMember(request, env, cors) {
  const token = bearerToken(request);
  const raw = await readJson(request);
  if (!token) return json({ error: 'unauthorized' }, 401, cors);
  if (!raw || typeof raw.household !== 'string' || !HOUSEHOLD_ID.test(raw.household) ||
      typeof raw.id !== 'string' || !isMemberId(raw.id)) {
    return json({ error: 'bad_member' }, 400, cors);
  }
  const db = env.DB;
  if (!await ensureHousehold(db, raw.household, await hashToken(token), new Date().toISOString())) {
    return json({ error: 'unauthorized' }, 401, cors);
  }
  await db.prepare('DELETE FROM members WHERE household_id = ? AND member_id = ?')
    .bind(raw.household, raw.id).run();
  return await memberDirectory(db, raw.household, cors);
}

function isMemberId(id) {
  return /^mem_[A-Za-z0-9_-]{16,48}$/.test(id) || id === 'me' || id === 'partner';
}

async function memberDirectory(db, household, cors) {
  const rows = await db.prepare('SELECT member_id AS id, display_name AS name FROM members WHERE household_id = ? ORDER BY rowid')
    .bind(household).all();
  const aliases = await db.prepare('SELECT legacy_id, member_id FROM member_aliases WHERE household_id = ?')
    .bind(household).all();
  return json({
    members: rows.results ?? [],
    aliases: Object.fromEntries((aliases.results ?? []).map((a) => [a.legacy_id, a.member_id])),
  }, 200, cors);
}

/** `GET /ops?household=<id>&since=<cursor>[&limit=<n>][&issue=<id>]` */
async function handlePull(request, env, url, cors) {
  const householdId = url.searchParams.get('household') ?? '';
  if (!HOUSEHOLD_ID.test(householdId)) return json({ error: 'bad_household' }, 400, cors);

  const since = parseCursor(url.searchParams.get('since'));
  if (since === null) return json({ error: 'bad_since' }, 400, cors);

  const limit = clampLimit(url.searchParams.get('limit'));
  if (limit === null) return json({ error: 'bad_limit' }, 400, cors);

  // 1件だけに絞る（1件リンクのページ用）。無ければ世帯の全部。
  const issueId = url.searchParams.get('issue');
  if (issueId !== null && (issueId.length === 0 || issueId.length > 128)) {
    return json({ error: 'bad_issue' }, 400, cors);
  }

  const token = bearerToken(request);
  if (token === null) return json({ error: 'unauthorized' }, 401, cors);

  const db = env.DB;
  const now = new Date().toISOString();
  const owner = await ensureHousehold(db, householdId, await hashToken(token), now);
  const grant = owner ? null : await findShareGrant(db, householdId, token, now);
  if (!owner && (!grant || grant.issue_id !== issueId)) return json({ error: 'unauthorized' }, 401, cors);
  if (grant && issueId !== grant.issue_id) return json({ error: 'unauthorized' }, 401, cors);

  const page = await pullOps(db, householdId, since, limit, issueId, { standalone: grant !== null });
  return json(page, 200, cors);
}

/** `POST /ops`  body: `{ "household": "<id>", "ops": [ ... ] }` */
async function handlePush(request, env, cors) {
  const token = bearerToken(request);
  if (token === null) return json({ error: 'unauthorized' }, 401, cors);

  const raw = await readJson(request);
  if (raw === null) return json({ error: 'bad_json' }, 400, cors);

  const householdId = typeof raw.household === 'string' ? raw.household : '';
  if (!HOUSEHOLD_ID.test(householdId)) return json({ error: 'bad_household' }, 400, cors);

  if (!Array.isArray(raw.ops)) return json({ error: 'bad_ops' }, 400, cors);
  if (raw.ops.length === 0) return json({ error: 'bad_ops' }, 400, cors);
  if (raw.ops.length > MAX_OPS_PER_POST) return json({ error: 'too_many_ops', max: MAX_OPS_PER_POST }, 400, cors);

  const ops = [];
  for (const [index, candidate] of raw.ops.entries()) {
    const op = parseOp(candidate);
    // 1件でも壊れていたら、まとめて断る（中途半端に預けると、端末の送信待ちが消える）。
    if (op === null) return json({ error: 'bad_op', index }, 400, cors);
    ops.push(op);
  }

  const db = env.DB;
  const now = new Date().toISOString();
  const owner = await ensureHousehold(db, householdId, await hashToken(token), now);
  const grant = owner ? null : await findShareGrant(db, householdId, token, now);
  if (!owner && !grant) return json({ error: 'unauthorized' }, 401, cors);
  if (grant && ops.some((op) => op.issueId !== grant.issue_id || op.kind !== 'assignee' ||
      op.member !== grant.member_id || op.data.assigneeId !== grant.member_id)) {
    return json({ error: 'share_scope' }, 403, cors);
  }

  const result = await pushOps(db, householdId, ops, now);
  return json(result, 200, cors);
}

async function handleCreateShare(request, env, cors) {
  const ownerToken = bearerToken(request);
  const raw = await readJson(request);
  if (!ownerToken) return json({ error: 'unauthorized' }, 401, cors);
  if (!raw) return json({ error: 'bad_json' }, 400, cors);
  const householdId = typeof raw.household === 'string' ? raw.household : '';
  const issueId = typeof raw.issue === 'string' ? raw.issue : '';
  const memberId = typeof raw.member === 'string' ? raw.member : '';
  const expiresAt = typeof raw.expiresAt === 'string' ? raw.expiresAt : '';
  const expiry = Date.parse(expiresAt);
  const nowDate = Date.now();
  if (!HOUSEHOLD_ID.test(householdId) || issueId.length < 1 || issueId.length > 128 ||
      memberId.length < 1 || memberId.length > 64 || !Number.isFinite(expiry) ||
      expiry <= nowDate || expiry > nowDate + 7 * 24 * 60 * 60 * 1000) {
    return json({ error: 'bad_share' }, 400, cors);
  }
  const db = env.DB;
  const now = new Date(nowDate).toISOString();
  if (!await ensureHousehold(db, householdId, await hashToken(ownerToken), now)) {
    return json({ error: 'unauthorized' }, 401, cors);
  }
  const shareToken = [...crypto.getRandomValues(new Uint8Array(32))]
    .map((byte) => byte.toString(16).padStart(2, '0')).join('');
  await db.prepare('INSERT INTO share_tokens (token_hash, household_id, issue_id, member_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(await hashToken(shareToken), householdId, issueId, memberId, new Date(expiry).toISOString(), now).run();
  return json({ token: shareToken, expiresAt: new Date(expiry).toISOString() }, 200, cors);
}

async function findShareGrant(db, householdId, token, now) {
  const grant = await db.prepare('SELECT issue_id, member_id, expires_at FROM share_tokens WHERE household_id = ? AND token_hash = ?')
    .bind(householdId, await hashToken(token)).first();
  return grant && grant.expires_at > now ? grant : null;
}

/** `DELETE /ops?household=<id>` 世帯を消す（opと世帯の行。端末の記録は残る）。 */
async function handleDelete(request, env, url, cors) {
  const householdId = url.searchParams.get('household') ?? '';
  if (!HOUSEHOLD_ID.test(householdId)) return json({ error: 'bad_household' }, 400, cors);

  const token = bearerToken(request);
  if (token === null) return json({ error: 'unauthorized' }, 401, cors);

  const db = env.DB;
  const allowed = await ensureHousehold(db, householdId, await hashToken(token), new Date().toISOString());
  if (!allowed) return json({ error: 'unauthorized' }, 401, cors);

  return json(await deleteHousehold(db, householdId), 200, cors);
}

/** `POST /household/rotate` body: `{ "household": "<id>", "token": "<新しいトークン>" }` */
async function handleRotate(request, env, cors) {
  const oldToken = bearerToken(request);
  if (oldToken === null) return json({ error: 'unauthorized' }, 401, cors);

  const raw = await readJson(request);
  if (raw === null) return json({ error: 'bad_json' }, 400, cors);

  const householdId = typeof raw.household === 'string' ? raw.household : '';
  if (!HOUSEHOLD_ID.test(householdId)) return json({ error: 'bad_household' }, 400, cors);

  const newToken = typeof raw.token === 'string' ? raw.token.trim() : '';
  if (newToken.length < MIN_TOKEN_LENGTH) return json({ error: 'bad_token' }, 400, cors);

  const db = env.DB;
  const now = new Date().toISOString();
  // 古いトークンで認証する（ensureHousehold は合っていれば true。作るのは既存世帯だけ）。
  const allowed = await ensureHousehold(db, householdId, await hashToken(oldToken), now);
  if (!allowed) return json({ error: 'unauthorized' }, 401, cors);

  const ok = await rotateToken(db, householdId, await hashToken(newToken), now);
  if (!ok) return json({ error: 'not_found' }, 404, cors);
  return json({ rotated: true }, 200, cors);
}

/** 端末が送ってきた op を1つ検査する。壊れていれば null。 */
function parseOp(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const id = typeof raw.id === 'string' ? raw.id : '';
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId : '';
  const kind = typeof raw.kind === 'string' ? raw.kind : '';
  const issueId = typeof raw.issueId === 'string' ? raw.issueId : '';
  const at = typeof raw.at === 'string' ? raw.at : '';
  const lamport = Number.isInteger(raw.lamport) ? raw.lamport : null;

  if (id.length === 0 || id.length > 128) return null;
  if (deviceId.length === 0 || deviceId.length > 64) return null;
  if (issueId.length === 0 || issueId.length > 128) return null;
  if (at.length === 0 || at.length > 40) return null;
  // Keep wire clocks well below Web's floating-point integer precision limit.
  if (lamport === null || lamport < 1 || lamport > 2147483647) return null;
  if (!OP_KIND.test(kind)) return null;
  // op_id は端末側と同じ規則（`<端末id>:<論理時計>`）。ここが崩れると重複を畳めない。
  if (id !== `${deviceId}:${lamport}`) return null;

  const data = raw.data === undefined || raw.data === null ? {} : raw.data;
  if (typeof data !== 'object' || Array.isArray(data)) return null;
  if (!validKnownOpData(kind, data)) return null;

  const derivedFrom = raw.derivedFrom === undefined || raw.derivedFrom === null ? null : raw.derivedFrom;
  if (derivedFrom !== null && (typeof derivedFrom !== 'string' || derivedFrom.length === 0 || derivedFrom.length > 128)) return null;

  // 書いた人（member_id）。無ければ null。長すぎるものは壊れたopとして断る。
  const member = raw.member === undefined || raw.member === null ? null : raw.member;
  if (member !== null && (typeof member !== 'string' || member.length === 0 || member.length > 64)) return null;

  // payload には送られてきた op を丸ごと入れる（知らない項目も落とさない）。
  return { ...raw, id, deviceId, lamport, kind, issueId, at, data, derivedFrom };
}

/** Reject malformed fields understood by this server/client protocol. Preserve unknown fields. */
function validKnownOpData(kind, data) {
  const optionalString = key => !Object.hasOwn(data, key) || data[key] === null || typeof data[key] === 'string';
  const optionalDate = key => !Object.hasOwn(data, key) || data[key] === null ||
    (typeof data[key] === 'string' && data[key].length <= 40 && Number.isFinite(Date.parse(data[key])));
  const validRecurrence = value => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    if (value.kind === 'none' || value.kind === 'daily') return true;
    if (value.kind === 'weekdays') return Array.isArray(value.weekdays) && value.weekdays.length > 0 &&
      value.weekdays.every(day => Number.isInteger(day) && day >= 1 && day <= 7);
    if (value.kind === 'everyDays') return Number.isInteger(value.everyDays) && value.everyDays >= 1 &&
      (!Object.hasOwn(value, 'fromCompletion') || typeof value.fromCompletion === 'boolean');
    return false;
  };

  switch (kind) {
    case 'add':
      return typeof data.title === 'string' && data.title.trim().length > 0 &&
        optionalString('assigneeId') && optionalDate('dueDate') &&
        optionalString('seriesId') && optionalString('originIssueId') &&
        (!Object.hasOwn(data, 'recurrence') || data.recurrence === null || validRecurrence(data.recurrence));
    case 'rename':
      return typeof data.title === 'string' && data.title.trim().length > 0;
    case 'assignee':
      return Object.hasOwn(data, 'assigneeId') && optionalString('assigneeId');
    case 'due':
      return Object.hasOwn(data, 'dueDate') && optionalDate('dueDate');
    case 'recurrence':
      return Object.hasOwn(data, 'recurrence') && data.recurrence !== null && validRecurrence(data.recurrence);
    case 'comment':
      return typeof data.text === 'string' && data.text.trim().length > 0;
    case 'status':
      return ['open', 'doing', 'waiting', 'done'].includes(data.status);
    default:
      return true;
  }
}

function parseCursor(raw) {
  if (raw === null || raw === '') return 0;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) return null;
  return value;
}

function bearerToken(request) {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Bearer (.+)$/.exec(header.trim());
  if (match === null) return null;
  const token = match[1].trim();
  return token.length < MIN_TOKEN_LENGTH ? null : token;
}

async function readJson(request) {
  const text = await request.text();
  if (text.length === 0 || new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function corsHeaders(request, env) {
  // 本番はアプリと同じドメインに置くので CORS は要らないが、
  // 開発中（flutter run -d web-server など）は別のポートになるので開けておく。
  const allowed = (env && env.ALLOWED_ORIGIN) || request.headers.get('origin') || '*';
  return {
    'access-control-allow-origin': allowed,
      'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
    'access-control-max-age': '86400',
    vary: 'origin',
  };
}

function json(body, status, cors) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...cors },
  });
}
