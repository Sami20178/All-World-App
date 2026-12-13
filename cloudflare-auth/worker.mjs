import { handleMessengerRoute } from "./messenger.mjs";
import { handleNotificationsRoute } from "./notifications.mjs";

const COOKIE_NAME = "allworld.sid";
const SESSION_TTL = 7 * 24 * 60 * 60 * 1000;
const RATE_WINDOW = 15 * 60 * 1000;
const PBKDF2_ITERATIONS = 100000;
const USERNAME_PATTERN = /^[A-Za-z0-9_-]{3,32}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DUMMY_HASH = "pbkdf2$100000$YWFhYWFhYWFhYWFhYWFhYQ$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

const SCHEMA = [
  "CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT NOT NULL, username_normalized TEXT NOT NULL UNIQUE, email TEXT, email_normalized TEXT, password_hash TEXT NOT NULL, created_at TEXT NOT NULL, account_number INTEGER UNIQUE, banned_until INTEGER, permanent_ban INTEGER NOT NULL DEFAULT 0, ban_reason TEXT)",
  "CREATE UNIQUE INDEX IF NOT EXISTS users_email_normalized_idx ON users(email_normalized) WHERE email_normalized IS NOT NULL",
  "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS account_id_sequence (id INTEGER PRIMARY KEY CHECK(id=1), next_value INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id)",
  "CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at)",
  "CREATE TABLE IF NOT EXISTS account_links (user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, linked_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TEXT NOT NULL, PRIMARY KEY(user_id, linked_user_id), CHECK(user_id <> linked_user_id))",
  "CREATE TABLE IF NOT EXISTS user_data (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, type TEXT NOT NULL, data_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS user_data_user_idx ON user_data(user_id, updated_at)",
  "CREATE TABLE IF NOT EXISTS auth_rate_limits (key_hash TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL)",
  "CREATE TABLE IF NOT EXISTS oauth_identities (provider TEXT NOT NULL, provider_user_id TEXT NOT NULL, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, display_name TEXT NOT NULL, created_at TEXT NOT NULL, PRIMARY KEY(provider, provider_user_id))",
  "CREATE INDEX IF NOT EXISTS oauth_identities_user_idx ON oauth_identities(user_id)",
  "CREATE TABLE IF NOT EXISTS oauth_states (state_hash TEXT PRIMARY KEY, provider TEXT NOT NULL, code_verifier TEXT, user_id TEXT, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS oauth_states_expiry_idx ON oauth_states(expires_at)",
  "CREATE TABLE IF NOT EXISTS oauth_nonces (state_hash TEXT PRIMARY KEY, nonce_hash TEXT NOT NULL, expires_at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS oauth_nonces_expiry_idx ON oauth_nonces(expires_at)",
  "CREATE TABLE IF NOT EXISTS messenger_invitations (id TEXT PRIMARY KEY, sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, receiver_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined')), conversation_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, CHECK(sender_id <> receiver_id))",
  "CREATE INDEX IF NOT EXISTS messenger_invitations_receiver_idx ON messenger_invitations(receiver_id,status,created_at)",
  "CREATE INDEX IF NOT EXISTS messenger_invitations_sender_idx ON messenger_invitations(sender_id,status,created_at)",
  "CREATE TABLE IF NOT EXISTS messenger_conversations (id TEXT PRIMARY KEY, kind TEXT NOT NULL DEFAULT 'direct' CHECK(kind IN ('direct','group')), dm_key TEXT UNIQUE, title TEXT, created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL, updated_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS messenger_participants (conversation_id TEXT NOT NULL REFERENCES messenger_conversations(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, joined_at TEXT NOT NULL, last_read_at TEXT, PRIMARY KEY(conversation_id,user_id))",
  "CREATE INDEX IF NOT EXISTS messenger_participants_user_idx ON messenger_participants(user_id,conversation_id)",
  "CREATE TABLE IF NOT EXISTS messenger_group_settings (conversation_id TEXT PRIMARY KEY REFERENCES messenger_conversations(id) ON DELETE CASCADE, visibility TEXT NOT NULL CHECK(visibility IN ('private','public')), pin_salt TEXT NOT NULL, pin_hash TEXT NOT NULL, min_rank TEXT NOT NULL DEFAULT 'member', created_at TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS messenger_group_requests (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES messenger_conversations(id) ON DELETE CASCADE, requester_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','accepted','declined')), created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(conversation_id,requester_id))",
  "CREATE INDEX IF NOT EXISTS messenger_group_requests_conversation_idx ON messenger_group_requests(conversation_id,status,created_at)",
  "CREATE INDEX IF NOT EXISTS messenger_group_requests_requester_idx ON messenger_group_requests(requester_id,status,created_at)",
  "CREATE TABLE IF NOT EXISTS messenger_messages (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES messenger_conversations(id) ON DELETE CASCADE, sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL, created_at TEXT NOT NULL, edited_at TEXT)",
  "CREATE INDEX IF NOT EXISTS messenger_messages_conversation_idx ON messenger_messages(conversation_id,created_at)",
  "CREATE TABLE IF NOT EXISTS messenger_attachments (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES messenger_conversations(id) ON DELETE CASCADE, message_id TEXT NOT NULL REFERENCES messenger_messages(id) ON DELETE CASCADE, uploader_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, file_name TEXT NOT NULL, content_type TEXT NOT NULL, size_bytes INTEGER NOT NULL, created_at TEXT NOT NULL)",
  "CREATE INDEX IF NOT EXISTS messenger_attachments_conversation_idx ON messenger_attachments(conversation_id,created_at)",
  "CREATE TABLE IF NOT EXISTS messenger_attachment_chunks (attachment_id TEXT NOT NULL REFERENCES messenger_attachments(id) ON DELETE CASCADE, chunk_index INTEGER NOT NULL, chunk_data BLOB NOT NULL, PRIMARY KEY(attachment_id,chunk_index))",
  "CREATE TABLE IF NOT EXISTS messenger_calls (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES messenger_conversations(id) ON DELETE CASCADE, caller_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, callee_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, media_type TEXT NOT NULL CHECK(media_type IN ('audio','video')), status TEXT NOT NULL CHECK(status IN ('ringing','accepted','declined','ended','missed')), offer_sdp TEXT NOT NULL, answer_sdp TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, ended_at TEXT)",
  "CREATE INDEX IF NOT EXISTS messenger_calls_callee_idx ON messenger_calls(callee_id,status,created_at)",
  "CREATE TABLE IF NOT EXISTS messenger_call_ice (id TEXT PRIMARY KEY, call_id TEXT NOT NULL REFERENCES messenger_calls(id) ON DELETE CASCADE, sender_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, candidate_json TEXT NOT NULL, created_at TEXT NOT NULL)"
];
// D1 statements are intentionally run inside each request. Do not cache
// a Promise across Worker requests: Cloudflare can end the request that
// created it before another request awaits it.

function getAllowedOrigin(env) {
  try {
    const origin = new URL(String(env.APP_ORIGIN || ""));
    return origin.protocol === "https:" ? origin.origin : "";
  } catch {
    return "";
  }
}

function originAllowed(request, env) {
  const origin = request.headers.get("Origin");
  const allowed = getAllowedOrigin(env);
  return Boolean(origin && allowed && origin === allowed);
}

function responseHeaders(request, env, extra = {}) {
  const headers = new Headers({
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Vary": "Origin",
    ...extra
  });
  if (originAllowed(request, env)) {
    headers.set("Access-Control-Allow-Origin", getAllowedOrigin(env));
    headers.set("Access-Control-Allow-Credentials", "true");
    headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Content-Type, X-All-World-Request");
    headers.set("Access-Control-Max-Age", "600");
  }
  return headers;
}

function json(request, env, data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders(request, env, extra)
  });
}

function cookieValue(request, name = COOKIE_NAME) {
  const header = request.headers.get("Cookie") || "";
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return "";
}

function sessionCookie(token) {
  return COOKIE_NAME + "=" + token + "; Path=/; Max-Age=" + Math.floor(SESSION_TTL / 1000) + "; HttpOnly; Secure; SameSite=None";
}

function expiredCookie() {
  return COOKIE_NAME + "=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None";
}

function b64url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromB64url(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - value.length % 4) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha256(value) {
  return b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

function randomToken(size = 32) {
  const bytes = new Uint8Array(size);
  crypto.getRandomValues(bytes);
  return b64url(bytes);
}

async function ensureSchema(db) {
  if (!db || typeof db.prepare !== "function") throw new Error("AUTH_DB binding missing");
  for (const statement of SCHEMA) {
    await db.prepare(statement).run();
  }
  try {
    await db.prepare("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'").run();
  } catch (error) {
    if (!String(error && error.message || error).toLowerCase().includes("duplicate column")) throw error;
  }
  try {
    await db.prepare("ALTER TABLE users ADD COLUMN account_number INTEGER").run();
  } catch (error) {
    if (!String(error && error.message || error).toLowerCase().includes("duplicate column")) throw error;
  }
  for (const [column, definition] of [["banned_until", "INTEGER"], ["permanent_ban", "INTEGER NOT NULL DEFAULT 0"], ["ban_reason", "TEXT"]]) {
    try { await db.prepare(`ALTER TABLE users ADD COLUMN ${column} ${definition}`).run(); }
    catch (error) { if (!String(error && error.message || error).toLowerCase().includes("duplicate column")) throw error; }
  }
  await db.prepare("UPDATE users SET account_number=CASE username_normalized WHEN 'sami' THEN 0 WHEN 'yassin' THEN 1 WHEN 'test' THEN 2 ELSE 3 + (SELECT COUNT(*) FROM users AS earlier WHERE earlier.account_number IS NULL AND earlier.username_normalized NOT IN ('sami','yassin','test') AND (earlier.created_at < users.created_at OR (earlier.created_at = users.created_at AND earlier.id < users.id))) END WHERE account_number IS NULL").run();
  await db.prepare("UPDATE users SET role=CASE account_number WHEN 0 THEN 'owner' WHEN 1 THEN 'admin_star_plus' END WHERE account_number IN (0,1)").run();
  await db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS users_account_number_idx ON users(account_number)").run();
  await db.prepare("INSERT OR IGNORE INTO account_id_sequence(id,next_value) SELECT 1, MAX(3, COALESCE(MAX(account_number)+1,3)) FROM users").run();
  await db.prepare("UPDATE account_id_sequence SET next_value=MAX(next_value, (SELECT COALESCE(MAX(account_number)+1,3) FROM users)) WHERE id=1").run();
}

async function allocateAccountNumber(db) {
  // Reserved IDs 0–2 are assigned only during the one-time migration of
  // existing trusted accounts. New registrations can never claim them by name.
  const row = await db.prepare("UPDATE account_id_sequence SET next_value=next_value+1 WHERE id=1 RETURNING next_value-1 AS account_number").first();
  if (!row || !Number.isInteger(Number(row.account_number))) throw new Error("account_id_allocation_failed");
  return Number(row.account_number);
}

async function readJson(request) {
  const length = Number(request.headers.get("Content-Length") || 0);
  if (length > 32768) throw new Error("body_too_large");
  const raw = await request.text();
  if (raw.length > 32768) throw new Error("body_too_large");
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("invalid_json");
  }
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_number === null || row.account_number === undefined ? null : Number(row.account_number),
    username: row.username,
    email: row.email || null,
    role: ["member","verified","star_creator","creator","moderator","admin","admin_star_plus","owner"].includes(String(row.role || "member").toLowerCase()) ? String(row.role || "member").toLowerCase() : "member",
    createdAt: row.created_at
  };
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: PBKDF2_ITERATIONS,
    hash: "SHA-256"
  }, key, 256);
  return "pbkdf2$" + PBKDF2_ITERATIONS + "$" + b64url(salt) + "$" + b64url(new Uint8Array(bits));
}

function constantTimeEqual(left, right) {
  const a = left instanceof Uint8Array ? left : new Uint8Array(left);
  const b = right instanceof Uint8Array ? right : new Uint8Array(right);
  let difference = a.length ^ b.length;
  const length = Math.max(a.length, b.length);
  for (let i = 0; i < length; i++) difference |= (a[i] || 0) ^ (b[i] || 0);
  return difference === 0;
}

async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations !== 100000) return false;
  let salt;
  let expected;
  try {
    salt = fromB64url(parts[2]);
    expected = fromB64url(parts[3]);
  } catch {
    return false;
  }
  if (salt.length < 16 || expected.length !== 32) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations,
    hash: "SHA-256"
  }, key, 256);
  return constantTimeEqual(new Uint8Array(bits), expected);
}

async function createSession(env, userId) {
  const token = randomToken(32);
  const now = Date.now();
  const expires = now + SESSION_TTL;
  await env.AUTH_DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now).run();
  await env.AUTH_DB.prepare("INSERT INTO sessions(token_hash, user_id, expires_at, created_at) VALUES(?,?,?,?)")
    .bind(await sha256(token), userId, expires, now).run();
  return token;
}

async function revokeCurrentSession(request, env) {
  const token = cookieValue(request);
  if (token) await env.AUTH_DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha256(token)).run();
}

async function currentSession(request, env) {
  const token = cookieValue(request);
  if (!token) return null;
  const tokenHash = await sha256(token);
  const row = await env.AUTH_DB.prepare(
    "SELECT s.token_hash, s.expires_at, u.id, u.username, u.email, u.email_normalized, u.password_hash, u.role, u.account_number, u.created_at, u.banned_until, u.permanent_ban FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=?"
  ).bind(tokenHash).first();
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    await env.AUTH_DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(tokenHash).run();
    return null;
  }
  if (Number(row.permanent_ban) === 1 || (row.banned_until && Number(row.banned_until) > Date.now())) {
    await env.AUTH_DB.prepare("DELETE FROM sessions WHERE user_id=?").bind(row.id).run();
    return null;
  }
  return { user: row, tokenHash };
}

async function rateLimitKey(env, value) {
  const secret = String(env.RATE_LIMIT_SECRET || "");
  if (secret.length < 32) throw new Error("RATE_LIMIT_SECRET missing");
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), {
    name: "HMAC",
    hash: "SHA-256"
  }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value))));
}

async function consumeRateLimit(request, env, action, identity, limit) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await rateLimitKey(env, ip + "|" + action + "|" + String(identity || "").toLowerCase());
  const now = Date.now();
  const cutoff = now - RATE_WINDOW;
  await env.AUTH_DB.prepare(
    "INSERT INTO auth_rate_limits(key_hash, window_start, count) VALUES(?,?,1) " +
    "ON CONFLICT(key_hash) DO UPDATE SET " +
    "count=CASE WHEN auth_rate_limits.window_start <= ? THEN 1 ELSE auth_rate_limits.count + 1 END, " +
    "window_start=CASE WHEN auth_rate_limits.window_start <= ? THEN ? ELSE auth_rate_limits.window_start END"
  ).bind(key, now, cutoff, cutoff, now).run();
  const row = await env.AUTH_DB.prepare("SELECT count FROM auth_rate_limits WHERE key_hash=?").bind(key).first();
  if (Math.random() < 0.01) {
    await env.AUTH_DB.prepare("DELETE FROM auth_rate_limits WHERE window_start < ?").bind(now - 24 * 60 * 60 * 1000).run();
  }
  return Number(row && row.count) <= limit;
}

async function requireSession(request, env) {
  const session = await currentSession(request, env);
  if (!session) return { response: json(request, env, { error: "Bitte melde dich an." }, 401) };
  return { session };
}


const OAUTH_RESERVED_PROVIDERS = new Set(["apple", "supercell"]);
const OAUTH_RESERVED_PARAMS = new Set(["client_id", "client_secret", "redirect_uri", "response_type", "state", "nonce", "code_challenge", "code_challenge_method", "scope"]);

function secureHttpsUrl(value) {
  try {
    const url = new URL(typeof value === "string" ? value : "");
    if (url.protocol !== "https:" || url.username || url.password || url.hash) return "";
    return url.toString();
  } catch {
    return "";
  }
}

function secureHttpsIssuer(value) {
  if (typeof value !== "string" || value.length > 512) return "";
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return "";
    return value;
  } catch {
    return "";
  }
}

function readOAuthField(value, path) {
  if (!value || typeof value !== "object" || typeof path !== "string" || !/^[A-Za-z0-9_.-]{1,120}$/.test(path)) return undefined;
  return path.split(".").reduce((current, part) => current && typeof current === "object" ? current[part] : undefined, value);
}

function parseOAuthProviders(env) {
  const raw = typeof env.OAUTH_PROVIDERS_JSON === "string" ? env.OAUTH_PROVIDERS_JSON : "";
  if (!raw || raw.length > 65536) return {};
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return {}; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const providers = {};
  for (const [rawSlug, item] of Object.entries(parsed)) {
    const slug = rawSlug.toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(slug) || OAUTH_RESERVED_PROVIDERS.has(slug)) continue;
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const clientId = typeof item.clientId === "string" ? item.clientId.trim() : "";
    const clientSecret = typeof item.clientSecret === "string" ? item.clientSecret : "";
    const authorizeUrl = secureHttpsUrl(item.authorizeUrl);
    const tokenUrl = secureHttpsUrl(item.tokenUrl);
    const userInfoUrl = secureHttpsUrl(item.userInfoUrl);
    if (!clientId || clientId.length > 2048 || !clientSecret || clientSecret.length > 8192 ||
        !authorizeUrl || !tokenUrl || !userInfoUrl) continue;
    const scopes = Array.isArray(item.scopes) ? item.scopes.join(" ") : String(item.scopes || "openid profile email");
    if (scopes.length > 500) continue;
    const oidc = item.oidc === true;
    const oidcIssuer = oidc ? secureHttpsIssuer(item.oidcIssuer) : "";
    const jwksUrl = oidc ? secureHttpsUrl(item.jwksUrl) : "";
    if (oidc && (!oidcIssuer || !jwksUrl || !scopes.split(/\s+/).includes("openid") || item.pkce !== true)) continue;
    const label = typeof item.label === "string" && item.label.trim().length <= 60 ? item.label.trim() : slug;
    const clientAuthMethod = item.clientAuthMethod === "basic" ? "basic" : "body";
    const extraAuthorizeParams = {};
    if (item.extraAuthorizeParams && typeof item.extraAuthorizeParams === "object" && !Array.isArray(item.extraAuthorizeParams)) {
      for (const [key, value] of Object.entries(item.extraAuthorizeParams).slice(0, 20)) {
        if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key) || OAUTH_RESERVED_PARAMS.has(key.toLowerCase())) continue;
        if (!["string", "number", "boolean"].includes(typeof value)) continue;
        const text = String(value);
        if (text.length <= 200) extraAuthorizeParams[key] = text;
      }
    }
    providers[slug] = {
      clientId,
      clientSecret,
      authorizeUrl,
      tokenUrl,
      userInfoUrl,
      oidc,
      oidcIssuer,
      jwksUrl,
      label: label || slug,
      scopes,
      clientAuthMethod,
      pkce: item.pkce === true,
      idField: typeof item.idField === "string" && item.idField.length <= 120 ? item.idField : "id",
      nameField: typeof item.nameField === "string" && item.nameField.length <= 120 ? item.nameField : "name",
      userInfoPath: typeof item.userInfoPath === "string" && item.userInfoPath.length <= 120 ? item.userInfoPath : "",
      emailVerifiedField: typeof item.emailVerifiedField === "string" && item.emailVerifiedField.length <= 120 ? item.emailVerifiedField : "",
      clientIdHeader: typeof item.clientIdHeader === "string" && /^[A-Za-z0-9-]{1,64}$/.test(item.clientIdHeader) &&
        !["authorization", "cookie", "host", "content-length", "content-type"].includes(item.clientIdHeader.toLowerCase()) ? item.clientIdHeader : "",
      extraAuthorizeParams
    };
  }
  return providers;
}

async function verifyOidcIdToken(token, config, expectedNonceHash) {
  if (typeof token !== "string" || token.length > 16384 || !expectedNonceHash) throw new Error("invalid_id_token");
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some(part => !part || part.length > 12000)) throw new Error("invalid_id_token");

  let header;
  let claims;
  try {
    header = JSON.parse(new TextDecoder().decode(fromB64url(parts[0])));
    claims = JSON.parse(new TextDecoder().decode(fromB64url(parts[1])));
  } catch {
    throw new Error("invalid_id_token");
  }
  if (!header || typeof header !== "object" || Array.isArray(header) ||
      !claims || typeof claims !== "object" || Array.isArray(claims) ||
      header.crit !== undefined || typeof header.kid !== "string" || header.kid.length > 128) {
    throw new Error("invalid_id_token");
  }

  const alg = header.alg;
  if (alg !== "RS256" && alg !== "ES256") throw new Error("unsupported_id_token_alg");
  const jwksResponse = await fetch(config.jwksUrl, {
    method: "GET",
    headers: { "Accept": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10000)
  });
  if (!jwksResponse.ok) throw new Error("jwks_unavailable");
  const jwksText = await jwksResponse.text();
  if (jwksText.length > 65536) throw new Error("jwks_too_large");
  let jwks;
  try { jwks = JSON.parse(jwksText); } catch { throw new Error("invalid_jwks"); }
  if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length < 1 || jwks.keys.length > 50) {
    throw new Error("invalid_jwks");
  }
  const matchingKeys = jwks.keys.filter(key =>
    key && typeof key === "object" && key.kid === header.kid &&
    (key.use === undefined || key.use === "sig") &&
    (key.alg === undefined || key.alg === alg) &&
    (key.key_ops === undefined || (Array.isArray(key.key_ops) && key.key_ops.includes("verify")))
  );
  if (matchingKeys.length !== 1) throw new Error("signing_key_not_unique");
  const jwk = matchingKeys[0];
  if (["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some(field => jwk[field] !== undefined)) {
    throw new Error("private_jwk_not_allowed");
  }
  if (alg === "RS256") {
    const modulus = typeof jwk.n === "string" ? fromB64url(jwk.n) : new Uint8Array();
    if (jwk.kty !== "RSA" || modulus.length < 256 || modulus.length > 1024 ||
        typeof jwk.e !== "string" || !jwk.e) throw new Error("invalid_rsa_jwk");
  } else if (jwk.kty !== "EC" || jwk.crv !== "P-256" ||
      typeof jwk.x !== "string" || typeof jwk.y !== "string" ||
      fromB64url(jwk.x).length !== 32 || fromB64url(jwk.y).length !== 32) {
    throw new Error("invalid_ec_jwk");
  }

  let importAlgorithm;
  let verifyAlgorithm;
  if (alg === "RS256" && jwk.kty === "RSA") {
    importAlgorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    verifyAlgorithm = { name: "RSASSA-PKCS1-v1_5" };
  } else if (alg === "ES256" && jwk.kty === "EC" && jwk.crv === "P-256") {
    importAlgorithm = { name: "ECDSA", namedCurve: "P-256" };
    verifyAlgorithm = { name: "ECDSA", hash: "SHA-256" };
  } else {
    throw new Error("unsupported_id_token_key");
  }

  const publicKey = await crypto.subtle.importKey("jwk", jwk, importAlgorithm, false, ["verify"]);
  const signedBytes = new TextEncoder().encode(parts[0] + "." + parts[1]);
  const signature = fromB64url(parts[2]);
  const signatureValid = await crypto.subtle.verify(verifyAlgorithm, publicKey, signature, signedBytes);
  if (!signatureValid) throw new Error("invalid_id_token_signature");

  const now = Math.floor(Date.now() / 1000);
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== config.oidcIssuer ||
      !Array.isArray(audiences) || audiences.length < 1 || audiences.some(value => typeof value !== "string") ||
      !audiences.includes(config.clientId) ||
      (claims.azp !== undefined && (typeof claims.azp !== "string" || claims.azp !== config.clientId)) ||
      (audiences.length > 1 && claims.azp !== config.clientId) ||
      !Number.isFinite(claims.exp) || claims.exp <= now ||
      !Number.isFinite(claims.iat) || claims.iat > now + 300 || claims.iat < now - 3600 ||
      (claims.nbf !== undefined && (!Number.isFinite(claims.nbf) || claims.nbf > now + 300)) ||
      typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255 ||
      typeof claims.nonce !== "string" || !claims.nonce || claims.nonce.length > 256) {
    throw new Error("invalid_id_token_claims");
  }
  const nonceHash = await sha256(claims.nonce);
  if (!constantTimeEqual(new TextEncoder().encode(nonceHash), new TextEncoder().encode(expectedNonceHash))) {
    throw new Error("invalid_id_token_nonce");
  }
  return claims;
}

function apiOrigin(request, env) {
  const candidate = String(env.API_PUBLIC_URL || new URL(request.url).origin);
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return "";
    return url.origin;
  } catch {
    return "";
  }
}

function oauthStateCookieName(slug) {
  return "allworld.oauth." + slug;
}

function oauthStateCookie(slug, state) {
  return oauthStateCookieName(slug) + "=" + state + "; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=None";
}

function expiredOAuthStateCookie(slug) {
  return oauthStateCookieName(slug) + "=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None";
}

function oauthRedirect(env, values = {}, cookies = []) {
  const origin = getAllowedOrigin(env);
  if (!origin) {
    return new Response(JSON.stringify({ error: "APP_ORIGIN ist nicht als sichere HTTPS-Origin konfiguriert." }), {
      status: 503,
      headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8", "X-Content-Type-Options": "nosniff" }
    });
  }
  const target = new URL("/", origin);
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === "string" && value.length <= 200) target.searchParams.set(key, value);
  }
  const headers = new Headers({
    "Location": target.toString(),
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff"
  });
  for (const cookie of cookies) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 302, headers });
}

async function handleOAuthStart(request, env, db, slug) {
  const config = parseOAuthProviders(env)[slug];
  if (!config) return oauthRedirect(env, { oauth_error: "provider_not_configured" });
  const origin = apiOrigin(request, env);
  if (!origin || !getAllowedOrigin(env)) return json(request, env, { error: "OAuth-API oder Frontend-Origin ist nicht sicher konfiguriert." }, 503);
  if (!(await consumeRateLimit(request, env, "oauth-start", slug, 20))) {
    return oauthRedirect(env, { oauth_error: "login_failed" });
  }
  const current = await currentSession(request, env);
  const state = randomToken(32);
  const verifier = config.pkce ? randomToken(48) : "";
  const nonce = config.oidc ? randomToken(32) : "";
  const stateHash = await sha256(state);
  const now = Date.now();
  await db.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").bind(now).run();
  await db.prepare("DELETE FROM oauth_nonces WHERE expires_at <= ?").bind(now).run();
  await db.prepare("INSERT INTO oauth_states(state_hash,provider,code_verifier,user_id,expires_at,created_at) VALUES(?,?,?,?,?,?)")
    .bind(stateHash, slug, verifier || null, current ? current.user.id : null, now + 10 * 60 * 1000, now).run();
  if (nonce) {
    await db.prepare("INSERT INTO oauth_nonces(state_hash,nonce_hash,expires_at) VALUES(?,?,?)")
      .bind(stateHash, await sha256(nonce), now + 10 * 60 * 1000).run();
  }

  const callbackUrl = origin + "/api/auth/oauth/" + slug + "/callback";
  const authorize = new URL(config.authorizeUrl);
  for (const [key, value] of Object.entries(config.extraAuthorizeParams)) authorize.searchParams.set(key, value);
  authorize.searchParams.set("response_type", "code");
  authorize.searchParams.set("client_id", config.clientId);
  authorize.searchParams.set("redirect_uri", callbackUrl);
  authorize.searchParams.set("scope", config.scopes);
  authorize.searchParams.set("state", state);
  if (nonce) authorize.searchParams.set("nonce", nonce);
  if (verifier) {
    const challengeBytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    authorize.searchParams.set("code_challenge", b64url(challengeBytes));
    authorize.searchParams.set("code_challenge_method", "S256");
  }
  return new Response(null, {
    status: 302,
    headers: {
      "Location": authorize.toString(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "Set-Cookie": oauthStateCookie(slug, state),
      "X-Content-Type-Options": "nosniff"
    }
  });
}

async function handleOAuthCallback(request, env, db, slug) {
  const config = parseOAuthProviders(env)[slug];
  const clearStateCookie = expiredOAuthStateCookie(slug);
  if (!config || !getAllowedOrigin(env)) {
    return oauthRedirect(env, { oauth_error: "provider_not_configured" }, [clearStateCookie]);
  }
  const publicApiOrigin = apiOrigin(request, env);
  if (!publicApiOrigin) return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
  const url = new URL(request.url);
  const state = url.searchParams.get("state") || "";
  const cookieState = cookieValue(request, oauthStateCookieName(slug));
  if (!state || state.length > 256 || !cookieState ||
      !constantTimeEqual(new TextEncoder().encode(state), new TextEncoder().encode(cookieState))) {
    return oauthRedirect(env, { oauth_error: "invalid_state" }, [clearStateCookie]);
  }

  const stateHash = await sha256(state);
  const flow = await db.prepare("SELECT state_hash,provider,code_verifier,user_id,expires_at FROM oauth_states WHERE state_hash=? AND provider=? AND expires_at>?")
    .bind(stateHash, slug, Date.now()).first();
  if (!flow) return oauthRedirect(env, { oauth_error: "invalid_state" }, [clearStateCookie]);
  const nonceRow = config.oidc
    ? await db.prepare("SELECT nonce_hash FROM oauth_nonces WHERE state_hash=? AND expires_at>?").bind(stateHash, Date.now()).first()
    : null;
  if (config.oidc && (!nonceRow || typeof nonceRow.nonce_hash !== "string")) {
    return oauthRedirect(env, { oauth_error: "invalid_state" }, [clearStateCookie]);
  }
  const consumed = await db.prepare("DELETE FROM oauth_states WHERE state_hash=? AND provider=? AND expires_at>?")
    .bind(stateHash, slug, Date.now()).run();
  if (!consumed.meta || consumed.meta.changes !== 1) {
    return oauthRedirect(env, { oauth_error: "invalid_state" }, [clearStateCookie]);
  }
  if (config.oidc) {
    await db.prepare("DELETE FROM oauth_nonces WHERE state_hash=?").bind(stateHash).run();
  }

  if (url.searchParams.has("error") || !url.searchParams.get("code") || url.searchParams.get("code").length > 4096) {
    return oauthRedirect(env, { oauth_error: "provider_denied" }, [clearStateCookie]);
  }
  if (!(await consumeRateLimit(request, env, "oauth-callback", slug, 30))) {
    return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
  }

  if (flow.user_id) {
    const current = await currentSession(request, env);
    if (!current || current.user.id !== flow.user_id) {
      return oauthRedirect(env, { oauth_error: "account_missing" }, [clearStateCookie]);
    }
  }

  try {
    const callbackUrl = publicApiOrigin + "/api/auth/oauth/" + slug + "/callback";
    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code: url.searchParams.get("code"),
      redirect_uri: callbackUrl
    });
    const tokenHeaders = new Headers({ "Accept": "application/json" });
    if (config.clientAuthMethod === "basic") {
      tokenHeaders.set("Authorization", "Basic " + btoa(config.clientId + ":" + config.clientSecret));
    } else {
      tokenBody.set("client_id", config.clientId);
      tokenBody.set("client_secret", config.clientSecret);
    }
    if (flow.code_verifier) tokenBody.set("code_verifier", flow.code_verifier);
    tokenHeaders.set("Content-Type", "application/x-www-form-urlencoded");
    const tokenResponse = await fetch(config.tokenUrl, {
      method: "POST",
      headers: tokenHeaders,
      body: tokenBody.toString(),
      redirect: "error",
      signal: AbortSignal.timeout(10000)
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || typeof tokenData.access_token !== "string" || !tokenData.access_token) {
      return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
    }
    let oidcClaims = null;
    if (config.oidc) {
      if (typeof tokenData.id_token !== "string" || !nonceRow?.nonce_hash) {
        return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
      }
      try {
        oidcClaims = await verifyOidcIdToken(tokenData.id_token, config, nonceRow.nonce_hash);
      } catch {
        return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
      }
    }

    const userInfoHeaders = new Headers({
      "Authorization": "Bearer " + tokenData.access_token,
      "Accept": "application/json"
    });
    if (config.clientIdHeader) userInfoHeaders.set(config.clientIdHeader, config.clientId);
    const userInfoResponse = await fetch(config.userInfoUrl, {
      method: "GET",
      headers: userInfoHeaders,
      redirect: "error",
      signal: AbortSignal.timeout(10000)
    });
    const userInfo = await userInfoResponse.json().catch(() => ({}));
    if (!userInfoResponse.ok || !userInfo || typeof userInfo !== "object" || Array.isArray(userInfo)) {
      return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
    }
    const profile = config.userInfoPath ? readOAuthField(userInfo, config.userInfoPath) : userInfo;
    if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
      return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
    }
    if (config.oidc) {
      const userInfoSubject = readOAuthField(profile, "sub");
      if (typeof userInfoSubject !== "string" || userInfoSubject !== oidcClaims.sub) {
        return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
      }
    }
    const providerUserId = config.oidc
      ? oidcClaims.sub
      : readOAuthField(profile, config.idField) ?? readOAuthField(profile, "id") ?? readOAuthField(profile, "sub");
    if (providerUserId === undefined || providerUserId === null || !String(providerUserId) || String(providerUserId).length > 255) {
      return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
    }
    const providerUserIdText = String(providerUserId);
    const rawDisplayName = readOAuthField(profile, config.nameField) ?? readOAuthField(profile, "username") ?? slug;
    const displayName = String(rawDisplayName).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120) || slug;

    if (flow.user_id) {
      const identity = await db.prepare("SELECT user_id FROM oauth_identities WHERE provider=? AND provider_user_id=?")
        .bind(slug, providerUserIdText).first();
      if (identity && identity.user_id !== flow.user_id) {
        return oauthRedirect(env, { oauth_error: "identity_already_linked" }, [clearStateCookie]);
      }
      if (!identity) {
        await db.prepare("INSERT INTO oauth_identities(provider,provider_user_id,user_id,display_name,created_at) VALUES(?,?,?,?,?)")
          .bind(slug, providerUserIdText, flow.user_id, displayName, new Date().toISOString()).run();
      }
      return oauthRedirect(env, { oauth: "linked", provider: slug }, [clearStateCookie]);
    }

    let identity = await db.prepare("SELECT user_id FROM oauth_identities WHERE provider=? AND provider_user_id=?")
      .bind(slug, providerUserIdText).first();
    let userId = identity ? identity.user_id : "";
    if (userId) {
      const exists = await db.prepare("SELECT id FROM users WHERE id=?").bind(userId).first();
      if (!exists) {
        await db.prepare("DELETE FROM oauth_identities WHERE provider=? AND provider_user_id=?").bind(slug, providerUserIdText).run();
        userId = "";
      }
    }

    if (!userId) {
      const base = (slug + "_" + displayName).normalize("NFKD").toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 22) || slug;
      let username = "";
      for (let attempt = 0; attempt < 12; attempt++) {
        const suffix = randomToken(5).replace(/[^a-z0-9]/gi, "").toLowerCase().slice(0, 8);
        const candidate = (base + "_" + suffix).slice(0, 32);
        const taken = await db.prepare("SELECT 1 AS ok FROM users WHERE username_normalized=?").bind(candidate.toLowerCase()).first();
        if (!taken) { username = candidate; break; }
      }
      if (!username) return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);

      let email = "";
      const candidateEmail = readOAuthField(profile, "email");
      const verifiedValue = config.emailVerifiedField ? readOAuthField(profile, config.emailVerifiedField) : false;
      const emailVerified = verifiedValue === true || verifiedValue === "true";
      if (emailVerified && typeof candidateEmail === "string" && candidateEmail.length <= 254 && EMAIL_PATTERN.test(candidateEmail)) {
        const normalizedEmail = candidateEmail.trim().toLowerCase();
        const takenEmail = await db.prepare("SELECT id FROM users WHERE email_normalized=?").bind(normalizedEmail).first();
        if (!takenEmail) email = candidateEmail.trim();
      }
      const user = {
        id: crypto.randomUUID(),
        username,
        username_normalized: username.toLowerCase(),
        email: email || null,
        email_normalized: email ? email.toLowerCase() : null,
        password_hash: await hashPassword(randomToken(48)),
        created_at: new Date().toISOString()
      };
      user.account_number = await allocateAccountNumber(db);
      user.role = user.account_number === 0 ? "owner" : user.account_number === 1 ? "admin_star_plus" : "member";
      await db.prepare("INSERT INTO users(id,username,username_normalized,email,email_normalized,password_hash,created_at,account_number,role) VALUES(?,?,?,?,?,?,?,?,?)")
        .bind(user.id, user.username, user.username_normalized, user.email, user.email_normalized, user.password_hash, user.created_at, user.account_number, user.role).run();
      try {
        await db.prepare("INSERT INTO oauth_identities(provider,provider_user_id,user_id,display_name,created_at) VALUES(?,?,?,?,?)")
          .bind(slug, providerUserIdText, user.id, displayName, user.created_at).run();
        userId = user.id;
      } catch (error) {
        await db.prepare("DELETE FROM users WHERE id=?").bind(user.id).run();
        identity = await db.prepare("SELECT user_id FROM oauth_identities WHERE provider=? AND provider_user_id=?")
          .bind(slug, providerUserIdText).first();
        if (!identity) throw error;
        userId = identity.user_id;
      }
    }

    const linkedUser = await db.prepare("SELECT id,banned_until,permanent_ban FROM users WHERE id=?").bind(userId).first();
    if (!linkedUser) return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
    if (Number(linkedUser.permanent_ban) === 1 || (linkedUser.banned_until && Number(linkedUser.banned_until) > Date.now())) {
      return oauthRedirect(env, { oauth_error: "account_banned" }, [clearStateCookie]);
    }
    await revokeCurrentSession(request, env);
    const token = await createSession(env, userId);
    return oauthRedirect(env, { oauth: "success", provider: slug }, [clearStateCookie, sessionCookie(token)]);
  } catch {
    return oauthRedirect(env, { oauth_error: "login_failed" }, [clearStateCookie]);
  }
}

async function handle(request, env) {
  let authStage = "route";
  const url = new URL(request.url);
  const path = url.pathname;
  const authPath = path.startsWith("/api/auth/") || path.startsWith("/api/messenger/") || path.startsWith("/api/notifications/") || path.startsWith("/api/owner/") || path === "/api/account" || path.startsWith("/api/account/") || path === "/api/health" || path === "/api/ready";
  if (!authPath) return json(request, env, { error: "API-Endpunkt nicht gefunden." }, 404);

  if (request.method === "OPTIONS") {
    if (!originAllowed(request, env)) return json(request, env, { error: "Origin nicht erlaubt." }, 403);
    return new Response(null, { status: 204, headers: responseHeaders(request, env) });
  }

  if (request.method === "GET" && (path === "/api/health" || path === "/api/ready")) {
    try {
      if (String(env.RATE_LIMIT_SECRET || "").length < 32) {
        return json(request, env, { ok: false, ready: false, error: "Rate-Limit-Geheimnis ist nicht sicher konfiguriert." }, 503);
      }
      await ensureSchema(env.AUTH_DB);
      await env.AUTH_DB.prepare("SELECT 1 AS ok").first();
      return json(request, env, { ok: true, ready: true, service: "all-world-auth-api" });
    } catch {
      return json(request, env, { ok: false, ready: false, error: "Authentifizierungsdatenbank ist nicht verfügbar." }, 503);
    }
  }

  if (["POST", "PUT", "DELETE", "PATCH"].includes(request.method)) {
    if (!getAllowedOrigin(env)) return json(request, env, { error: "APP_ORIGIN ist nicht als sichere HTTPS-Origin konfiguriert." }, 503);
    if (!originAllowed(request, env)) return json(request, env, { error: "Anfrage-Origin nicht erlaubt." }, 403);
  }

  if (String(env.RATE_LIMIT_SECRET || "").length < 32) {
    return json(request, env, { error: "Rate-Limit-Geheimnis ist nicht sicher konfiguriert." }, 503);
  }

  try {
    authStage = "schema";
    await ensureSchema(env.AUTH_DB);
    const db = env.AUTH_DB;

    if (request.method === "GET" && path === "/api/owner/overview") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      if (Number(required.session.user.account_number) !== 0) {
        return json(request, env, { error: "Nur der Owner (Account ID 0) darf die globale Account-Übersicht öffnen." }, 403);
      }
      const now = Date.now();
      const rows = await db.prepare(
        "SELECT u.id,u.username,u.email,u.role,u.account_number,u.created_at,u.banned_until,u.permanent_ban,u.ban_reason," +
        "(SELECT COUNT(*) FROM user_data d WHERE d.user_id=u.id) AS data_count," +
        "(SELECT COUNT(*) FROM sessions s WHERE s.user_id=u.id AND s.expires_at>?) AS active_sessions," +
        "(SELECT COUNT(*) FROM account_links l WHERE l.user_id=u.id OR l.linked_user_id=u.id) AS linked_accounts " +
        "FROM users u ORDER BY u.account_number ASC,u.created_at ASC"
      ).bind(now).all();
      const accounts = (rows.results || []).map(row => ({
        accountId: row.account_number === null || row.account_number === undefined ? null : Number(row.account_number),
        username: row.username,
        email: row.email || null,
        role: String(row.role || "member"),
        createdAt: row.created_at,
        savedDataCount: Number(row.data_count || 0),
        activeSessions: Number(row.active_sessions || 0),
        linkedAccounts: Number(row.linked_accounts || 0),
        banStatus: Number(row.permanent_ban) === 1 ? "permanent" : (row.banned_until && Number(row.banned_until) > now ? "temporary" : "active"),
        bannedUntil: row.banned_until ? Number(row.banned_until) : null,
        banReason: row.ban_reason || null
      }));
      return json(request, env, {
        stats: {
          totalAccounts: accounts.length,
          activeSessions: accounts.reduce((sum, item) => sum + item.activeSessions, 0),
          savedDataRecords: accounts.reduce((sum, item) => sum + item.savedDataCount, 0)
        },
        accounts
      });
    }


    if (request.method === "POST" && path === "/api/owner/accounts/action") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      if (Number(required.session.user.account_number) !== 0) return json(request, env, { error: "Nur der Owner (Account ID 0) darf Accounts verwalten." }, 403);
      let body;
      try { body = await readJson(request); } catch { return json(request, env, { error: "Ungültiges JSON." }, 400); }
      const accountId = Number(body.accountId), action = typeof body.action === "string" ? body.action : "";
      if (!Number.isSafeInteger(accountId) || accountId < 1) return json(request, env, { error: "Ungültige Account-ID. Der Owner-Account ist geschützt." }, 400);
      const target = await db.prepare("SELECT id,username FROM users WHERE account_number=?").bind(accountId).first();
      if (!target) return json(request, env, { error: "Account nicht gefunden." }, 404);
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0,200) : "Durch Owner gesperrt";
      const now = Date.now();
      if (action === "temporary_ban") {
        const value = Number(body.durationValue);
        const unit = typeof body.durationUnit === "string" ? body.durationUnit : "";
        const unitMilliseconds = {
          seconds: 1000,
          minutes: 60 * 1000,
          hours: 60 * 60 * 1000,
          days: 24 * 60 * 60 * 1000,
          weeks: 7 * 24 * 60 * 60 * 1000,
          months: 30 * 24 * 60 * 60 * 1000,
          years: 365 * 24 * 60 * 60 * 1000
        };
        if (!Number.isSafeInteger(value) || value < 1 || !unitMilliseconds[unit]) {
          return json(request, env, { error: "Ungültige Sperrdauer oder Zeiteinheit." }, 400);
        }
        const durationMs = value * unitMilliseconds[unit];
        if (!Number.isSafeInteger(durationMs) || durationMs > 3650 * 24 * 60 * 60 * 1000) {
          return json(request, env, { error: "Die Sperrdauer darf höchstens 10 Jahre betragen." }, 400);
        }
        const until = now + durationMs;
        await db.batch([
          db.prepare("UPDATE users SET banned_until=?,permanent_ban=0,ban_reason=? WHERE id=?").bind(until,reason,target.id),
          db.prepare("DELETE FROM sessions WHERE user_id=?").bind(target.id)
        ]);
        return json(request, env, { ok: true, action, accountId, bannedUntil: until });
      }
      if (action === "permanent_ban") {
        await db.batch([
          db.prepare("UPDATE users SET banned_until=NULL,permanent_ban=1,ban_reason=? WHERE id=?").bind(reason,target.id),
          db.prepare("DELETE FROM sessions WHERE user_id=?").bind(target.id)
        ]);
        return json(request, env, { ok: true, action, accountId });
      }
      if (action === "unban") {
        await db.prepare("UPDATE users SET banned_until=NULL,permanent_ban=0,ban_reason=NULL WHERE id=?").bind(target.id).run();
        return json(request, env, { ok: true, action, accountId });
      }
      if (action === "delete") {
        const id = target.id;
        await db.batch([
          db.prepare("UPDATE messenger_conversations SET created_by=(SELECT p.user_id FROM messenger_participants p WHERE p.conversation_id=messenger_conversations.id AND p.user_id<>? ORDER BY p.joined_at ASC,p.user_id ASC LIMIT 1) WHERE created_by=? AND EXISTS(SELECT 1 FROM messenger_participants p WHERE p.conversation_id=messenger_conversations.id AND p.user_id<>?)").bind(id,id,id),
          db.prepare("DELETE FROM messenger_conversations WHERE created_by=?").bind(id),
          db.prepare("DELETE FROM user_data WHERE user_id=?").bind(id),
          db.prepare("DELETE FROM account_links WHERE user_id=? OR linked_user_id=?").bind(id,id),
          db.prepare("DELETE FROM oauth_identities WHERE user_id=?").bind(id),
          db.prepare("DELETE FROM sessions WHERE user_id=?").bind(id),
          db.prepare("DELETE FROM users WHERE id=?").bind(id)
        ]);
        return json(request, env, { ok: true, action, accountId, deleted: true });
      }
      return json(request, env, { error: "Unbekannte Owner-Aktion." }, 400);
    }
    if (path.startsWith("/api/notifications/")) {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      const notificationResponse = await handleNotificationsRoute({
        request, env, db, session: required.session,
        consumeRateLimit, readJson, json, crypto
      });
      if (notificationResponse) return notificationResponse;
    }

    if (path.startsWith("/api/messenger/")) {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      const messengerResponse = await handleMessengerRoute({
        request, env, db, userId: required.session.user.id,
        consumeRateLimit, readJson, json, crypto
      });
      if (messengerResponse) return messengerResponse;
    }

    if (request.method === "GET" && path === "/api/auth/providers") {
      const providers = parseOAuthProviders(env);
      return json(request, env, {
        providers: Object.entries(providers).map(([id, config]) => ({ id, label: config.label, enabled: true })),
        oauthAvailable: Object.keys(providers).length > 0
      });
    }

    if (path.startsWith("/api/auth/oauth/")) {
      const match = path.match(/^\/api\/auth\/oauth\/([a-z0-9][a-z0-9_-]{0,31})(\/callback)?$/i);
      if (!match) return json(request, env, { error: "OAuth-Endpunkt nicht gefunden." }, 404);
      if (request.method !== "GET") return json(request, env, { error: "OAuth-Callback muss als GET aufgerufen werden." }, 405);
      const slug = match[1].toLowerCase();
      return match[2]
        ? await handleOAuthCallback(request, env, db, slug)
        : await handleOAuthStart(request, env, db, slug);
    }

    if (request.method === "POST" && path === "/api/auth/register") {
      authStage = "register.body";
      let body;
      try { body = await readJson(request); }
      catch (error) {
        return json(request, env, { error: error.message === "body_too_large" ? "Anfrage ist zu groß." : "Ungültiges JSON." }, 400);
      }
      const username = typeof body.username === "string" ? body.username.trim() : "";
      const email = typeof body.email === "string" ? body.email.trim() : "";
      const emailNormalized = email ? email.toLowerCase() : null;
      const password = typeof body.password === "string" ? body.password : "";
      authStage = "register.rate_limit";
      if (!(await consumeRateLimit(request, env, "register", "", 5))) {
        return json(request, env, { error: "Zu viele Registrierungsversuche. Bitte warte 15 Minuten." }, 429, { "Retry-After": "900" });
      }
      if (!USERNAME_PATTERN.test(username)) {
        return json(request, env, { error: "Der Benutzername muss 3–32 Zeichen lang sein und darf Buchstaben, Zahlen, _ und - enthalten." }, 400);
      }
      if (!email || email.length > 254 || !EMAIL_PATTERN.test(email)) {
        return json(request, env, { error: "Gib eine gültige E-Mail-Adresse ein." }, 400);
      }
      if (password.length < 8 || password.length > 72 || new TextEncoder().encode(password).length > 72) {
        return json(request, env, { error: "Das Passwort muss 8–72 Zeichen lang sein." }, 400);
      }
      const user = {
        id: crypto.randomUUID(),
        username,
        username_normalized: username.toLowerCase(),
        email: email || null,
        email_normalized: emailNormalized,
        password_hash: await hashPassword(password),
        created_at: new Date().toISOString()
      };
      user.account_number = await allocateAccountNumber(db);
      user.role = user.account_number === 0 ? "owner" : user.account_number === 1 ? "admin_star_plus" : "member";
      authStage = "register.database_insert";
      try {
        await db.prepare("INSERT INTO users(id,username,username_normalized,email,email_normalized,password_hash,created_at,account_number,role) VALUES(?,?,?,?,?,?,?,?,?)")
          .bind(user.id, user.username, user.username_normalized, user.email, user.email_normalized, user.password_hash, user.created_at, user.account_number, user.role).run();
      } catch (error) {
        const message = String(error && error.message || "");
        if (message.includes("users.username_normalized")) return json(request, env, { error: "Dieser Benutzername ist bereits vergeben." }, 409);
        if (message.includes("users.email_normalized")) return json(request, env, { error: "Diese E-Mail-Adresse wird bereits verwendet." }, 409);
        if (/UNIQUE constraint failed: users\./i.test(message)) return json(request, env, { error: "Benutzername oder E-Mail-Adresse wird bereits verwendet." }, 409);
        throw error;
      }
      authStage = "register.session";
      authStage = "login.session";
      await revokeCurrentSession(request, env);
      const token = await createSession(env, user.id);
      return json(request, env, { user: publicUser(user) }, 201, { "Set-Cookie": sessionCookie(token) });
    }

    if (request.method === "POST" && path === "/api/auth/login") {
      authStage = "login.body";
      let body;
      try { body = await readJson(request); }
      catch (error) {
        return json(request, env, { error: error.message === "body_too_large" ? "Anfrage ist zu groß." : "Ungültiges JSON." }, 400);
      }
      const identifier = typeof body.username === "string" ? body.username.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      authStage = "login.rate_limit";
      const loginIpAllowed = await consumeRateLimit(request, env, "login-ip", "", 40);
      const loginIdentityAllowed = await consumeRateLimit(request, env, "login-identifier", identifier, 10);
      if (!loginIpAllowed || !loginIdentityAllowed) {
        return json(request, env, { error: "Zu viele Anmeldeversuche. Bitte warte 15 Minuten." }, 429, { "Retry-After": "900" });
      }
      if (!identifier || identifier.length > 254 || password.length > 72) {
        return json(request, env, { error: "Benutzername/E-Mail oder Passwort ist falsch." }, 401);
      }
      authStage = "login.user_lookup";
      const normalized = identifier.toLowerCase();
      const user = await db.prepare(
        "SELECT id,username,username_normalized,email,email_normalized,password_hash,role,account_number,created_at,banned_until,permanent_ban FROM users WHERE username_normalized=? OR email_normalized=? LIMIT 1"
      ).bind(normalized, normalized).first();
      authStage = "login.password_verify";
      const passwordOk = await verifyPassword(password, user ? user.password_hash : DUMMY_HASH);
      if (!user || !passwordOk) return json(request, env, { error: "Benutzername/E-Mail oder Passwort ist falsch." }, 401);
      if (Number(user.permanent_ban) === 1 || (user.banned_until && Number(user.banned_until) > Date.now())) {
        return json(request, env, { error: "Dieses Konto ist derzeit gesperrt. Wende dich an den All-World-Support oder den Owner." }, 403);
      }
      await revokeCurrentSession(request, env);
      const token = await createSession(env, user.id);
      return json(request, env, { user: publicUser(user) }, 200, { "Set-Cookie": sessionCookie(token) });
    }

    if (request.method === "GET" && path === "/api/auth/me") {
      const session = await currentSession(request, env);
      return json(request, env, { user: session ? publicUser(session.user) : null }, 200,
        session ? {} : (cookieValue(request) ? { "Set-Cookie": expiredCookie() } : {}));
    }

    if (request.method === "POST" && path === "/api/auth/logout") {
      const token = cookieValue(request);
      if (token) await db.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await sha256(token)).run();
      return json(request, env, { ok: true }, 200, { "Set-Cookie": expiredCookie() });
    }

    if (request.method === "GET" && path === "/api/auth/linked") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      const current = required.session.user;
      const rows = await db.prepare(
        "SELECT u.id,u.username,u.email,u.role,u.account_number,u.created_at FROM users u JOIN account_links l ON l.linked_user_id=u.id WHERE l.user_id=? ORDER BY u.username_normalized"
      ).bind(current.id).all();
      const accounts = [publicUser(current), ...(rows.results || []).map(publicUser).filter(row => row.id !== current.id)];
      return json(request, env, { accounts });
    }

    if (request.method === "POST" && path === "/api/auth/link") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      let body;
      try { body = await readJson(request); }
      catch { return json(request, env, { error: "Ungültiges JSON." }, 400); }
      const username = typeof body.username === "string" ? body.username.trim() : "";
      const password = typeof body.password === "string" ? body.password : "";
      if (!username || !password || username.length > 32 || password.length > 72) {
        return json(request, env, { error: "Gib Benutzername und Passwort des zu verbindenden Kontos ein." }, 400);
      }
      const linkIpAllowed = await consumeRateLimit(request, env, "link-ip", "", 20);
      const linkIdentityAllowed = await consumeRateLimit(request, env, "link-identity", username, 10);
      if (!linkIpAllowed || !linkIdentityAllowed) {
        return json(request, env, { error: "Zu viele Versuche. Bitte warte 15 Minuten." }, 429, { "Retry-After": "900" });
      }
      const target = await db.prepare("SELECT id,username,email,password_hash,role,account_number,created_at FROM users WHERE username_normalized=?")
        .bind(username.toLowerCase()).first();
      const passwordOk = await verifyPassword(password, target ? target.password_hash : DUMMY_HASH);
      if (!target || !passwordOk) return json(request, env, { error: "Kontodaten stimmen nicht. Bestätige das andere Konto mit seinem Passwort." }, 401);
      if (target.id === required.session.user.id) return json(request, env, { error: "Dieses Konto ist bereits aktiv." }, 400);
      const now = new Date().toISOString();
      await db.prepare("INSERT OR IGNORE INTO account_links(user_id,linked_user_id,created_at) VALUES(?,?,?)")
        .bind(required.session.user.id, target.id, now).run();
      await db.prepare("INSERT OR IGNORE INTO account_links(user_id,linked_user_id,created_at) VALUES(?,?,?)")
        .bind(target.id, required.session.user.id, now).run();
      return json(request, env, { account: publicUser(target) }, 201);
    }

    if (request.method === "POST" && path === "/api/auth/switch") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      let body;
      try { body = await readJson(request); }
      catch { return json(request, env, { error: "Ungültiges JSON." }, 400); }
      const accountId = typeof body.accountId === "string" ? body.accountId : "";
      const allowed = await db.prepare("SELECT 1 AS ok FROM account_links WHERE user_id=? AND linked_user_id=?")
        .bind(required.session.user.id, accountId).first();
      const target = allowed ? await db.prepare("SELECT id,username,email,role,account_number,created_at FROM users WHERE id=?").bind(accountId).first() : null;
      if (!target) return json(request, env, { error: "Dieses Konto ist nicht mit deinem aktiven Konto verbunden." }, 403);
      await db.prepare("DELETE FROM sessions WHERE token_hash=?").bind(required.session.tokenHash).run();
      const token = await createSession(env, target.id);
      return json(request, env, { user: publicUser(target) }, 200, { "Set-Cookie": sessionCookie(token) });
    }

    if (request.method === "GET" && path === "/api/account") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      return json(request, env, { user: publicUser(required.session.user) });
    }

    if (request.method === "GET" && path === "/api/account/data") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      const rows = await db.prepare("SELECT id,type,data_json,created_at,updated_at FROM user_data WHERE user_id=? ORDER BY updated_at DESC")
        .bind(required.session.user.id).all();
      const items = (rows.results || []).map(row => {
        let data = {};
        try { data = JSON.parse(row.data_json); } catch {}
        return { id: row.id, type: row.type, data, createdAt: row.created_at, updatedAt: row.updated_at };
      });
      return json(request, env, { items });
    }

    if (request.method === "POST" && path === "/api/account/data") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      let body;
      try { body = await readJson(request); }
      catch { return json(request, env, { error: "Ungültiges JSON." }, 400); }
      const type = typeof body.type === "string" ? body.type.trim() : "";
      const data = body.data;
      if (!type || type.length > 50 || !data || typeof data !== "object" || Array.isArray(data)) {
        return json(request, env, { error: "Gib einen Datentyp und ein JSON-Objekt ein." }, 400);
      }
      const dataJson = JSON.stringify(data);
      if (dataJson.length > 20000) return json(request, env, { error: "Der Datensatz ist zu groß." }, 413);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      await db.prepare("INSERT INTO user_data(id,user_id,type,data_json,created_at,updated_at) VALUES(?,?,?,?,?,?)")
        .bind(id, required.session.user.id, type, dataJson, now, now).run();
      return json(request, env, { item: { id, type, data, createdAt: now, updatedAt: now } }, 201);
    }

    if ((request.method === "PUT" || request.method === "DELETE") && path.startsWith("/api/account/data/")) {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      let id;
      try { id = decodeURIComponent(path.slice("/api/account/data/".length)); }
      catch { return json(request, env, { error: "Ungültige Datensatz-ID." }, 400); }
      if (!id || id.length > 100 || id.includes("/")) return json(request, env, { error: "Ungültige Datensatz-ID." }, 400);
      if (request.method === "DELETE") {
        const result = await db.prepare("DELETE FROM user_data WHERE id=? AND user_id=?").bind(id, required.session.user.id).run();
        if (!result.meta || result.meta.changes === 0) return json(request, env, { error: "Datensatz nicht gefunden." }, 404);
        return json(request, env, { ok: true });
      }
      let body;
      try { body = await readJson(request); }
      catch { return json(request, env, { error: "Ungültiges JSON." }, 400); }
      const type = typeof body.type === "string" ? body.type.trim() : "";
      const data = body.data;
      if (!type || type.length > 50 || !data || typeof data !== "object" || Array.isArray(data)) {
        return json(request, env, { error: "Gib einen Datentyp und ein JSON-Objekt ein." }, 400);
      }
      const dataJson = JSON.stringify(data);
      if (dataJson.length > 20000) return json(request, env, { error: "Der Datensatz ist zu groß." }, 413);
      const updatedAt = new Date().toISOString();
      const result = await db.prepare("UPDATE user_data SET type=?,data_json=?,updated_at=? WHERE id=? AND user_id=?")
        .bind(type, dataJson, updatedAt, id, required.session.user.id).run();
      if (!result.meta || result.meta.changes === 0) return json(request, env, { error: "Datensatz nicht gefunden." }, 404);
      return json(request, env, { item: { id, type, data, updatedAt } });
    }

    if (request.method === "DELETE" && path === "/api/account") {
      const required = await requireSession(request, env);
      if (required.response) return required.response;
      let body;
      try { body = await readJson(request); }
      catch { return json(request, env, { error: "Ungültiges JSON." }, 400); }
      const password = typeof body.password === "string" ? body.password : "";
      const passwordOk = password && password.length <= 72 && await verifyPassword(password, required.session.user.password_hash);
      if (!passwordOk) return json(request, env, { error: "Gib zur Bestätigung dein aktuelles Passwort ein." }, 401);
      const userId = required.session.user.id;
      // Preserve conversations for their remaining participants. A conversation's
      // creator is also its current owner, so transfer that reference before the
      // account row is deleted. Empty conversations are removed in the same batch.
      // D1 batch is transactional: any failed statement rolls back the full deletion.
      await db.batch([
        db.prepare(
          "UPDATE messenger_conversations SET created_by=(" +
          "SELECT p.user_id FROM messenger_participants p " +
          "WHERE p.conversation_id=messenger_conversations.id AND p.user_id<>? " +
          "ORDER BY p.joined_at ASC,p.user_id ASC LIMIT 1) " +
          "WHERE created_by=? AND EXISTS(" +
          "SELECT 1 FROM messenger_participants p " +
          "WHERE p.conversation_id=messenger_conversations.id AND p.user_id<>?)"
        ).bind(userId,userId,userId),
        db.prepare("DELETE FROM messenger_conversations WHERE created_by=?").bind(userId),
        db.prepare("DELETE FROM user_data WHERE user_id=?").bind(userId),
        db.prepare("DELETE FROM account_links WHERE user_id=? OR linked_user_id=?").bind(userId,userId),
        db.prepare("DELETE FROM oauth_identities WHERE user_id=?").bind(userId),
        db.prepare("DELETE FROM sessions WHERE user_id=?").bind(userId),
        db.prepare("DELETE FROM users WHERE id=?").bind(userId)
      ]);
      return json(request, env, { ok: true, deleted: true }, 200, { "Set-Cookie": expiredCookie() });
    }

    return json(request, env, { error: "API-Endpunkt nicht gefunden." }, 404);
  } catch (error) {
    // Keep internal details in server logs only; never expose database or secret data to clients.
    console.error("All World Auth API request failed", {
      method: request.method,
      path: new URL(request.url).pathname,
      stage: authStage,
      error: error && error.message ? error.message : String(error),
      stack: error && error.stack ? String(error.stack).slice(0, 4000) : ""
    });
    return json(request, env, { error: "Interner Authentifizierungsfehler. Bitte später erneut versuchen." }, 500);
  }
}

export default {
  async fetch(request, env) {
    return handle(request, env || {});
  }
};
