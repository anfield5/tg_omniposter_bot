'use strict';
/**
 * User-account publishers via MTProto (GramJS).
 *
 * Login happens in the bot chat: /addpublisher … -phone → /code → (optional) /password.
 * The resulting session string is stored by the backend in SQLite (never in the sheet).
 *
 * Safety rules built in:
 *   • an account only posts to chats it is already a member of (no joining, no resolving strangers);
 *   • text posts only;
 *   • messages are paced (CFG.ACCOUNT_SEND_DELAY_MS between sends);
 *   • FLOOD_WAIT is reported as 429 with retry_after and never ignored.
 */
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { computeCheck } = require('telegram/Password');
const bigInt = require('big-integer');

const ENTITY_CLASS = {
  bold: 'MessageEntityBold', italic: 'MessageEntityItalic', underline: 'MessageEntityUnderline',
  strikethrough: 'MessageEntityStrike', spoiler: 'MessageEntitySpoiler', code: 'MessageEntityCode',
  pre: 'MessageEntityPre', text_link: 'MessageEntityTextUrl', blockquote: 'MessageEntityBlockquote',
  expandable_blockquote: 'MessageEntityBlockquote', custom_emoji: 'MessageEntityCustomEmoji',
  url: 'MessageEntityUrl', email: 'MessageEntityEmail', hashtag: 'MessageEntityHashtag', mention: 'MessageEntityMention',
};

/** Bot API entities → MTProto entities (same UTF-16 offsets). */
function toMtEntities(entities) {
  return (entities || []).map((e) => {
    const Cls = Api[ENTITY_CLASS[e.type]];
    if (!Cls) return null;
    const p = { offset: e.offset, length: e.length };
    if (e.type === 'pre') p.language = e.language || '';
    if (e.type === 'text_link') p.url = e.url;
    if (e.type === 'custom_emoji') p.documentId = bigInt(e.custom_emoji_id);
    return new Cls(p);
  }).filter(Boolean);
}

/** GramJS error → Bot-API-like failure response. */
function mapError(e) {
  if (e && typeof e.seconds === 'number' && /FLOOD|wait/i.test(e.message || e.errorMessage || '')) {
    return { ok: false, error_code: 429, description: 'FLOOD_WAIT_' + e.seconds, parameters: { retry_after: e.seconds } };
  }
  const m = (e && (e.errorMessage || e.message)) || 'unknown error';
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED/.test(m)) {
    return { ok: false, error_code: 401, description: m + ' — the account session is no longer valid, remove and add the publisher again' };
  }
  if (/FORBIDDEN|BANNED|NOT_A_MEMBER|CHANNEL_PRIVATE|USER_RESTRICTED|PEER_FLOOD/.test(m)) return { ok: false, error_code: 403, description: m };
  return { ok: false, error_code: 400, description: m };
}

class Accounts {
  /**
   * @param apiId, apiHash  from https://my.telegram.org (TG_API_ID / TG_API_HASH)
   * @param delayMs         pause between messages of one account
   * @param clientFactory   (session) → TelegramClient (overridable for tests)
   */
  constructor({ apiId, apiHash, delayMs = 3000, logger = console, sleep, clientFactory } = {}) {
    this.apiId = Number(apiId) || 0;
    this.apiHash = apiHash || '';
    this.delayMs = delayMs;
    this.logger = logger;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.clientFactory = clientFactory || ((session) => {
      const c = new TelegramClient(new StringSession(session || ''), this.apiId, this.apiHash, { connectionRetries: 5, floodSleepThreshold: 0 });
      c.setLogLevel('error');
      c.setParseMode(undefined); // text is sent as is; formatting comes from entities
      return c;
    });
    this.pending = new Map(); // admin chatId → login in progress
    this.clients = new Map(); // publisher key → connected client
  }

  get enabled() { return !!(this.apiId && this.apiHash); }

  // -------------------------------- login --------------------------------

  async start({ chatId, phone, meta }) {
    if (!this.enabled) return { error: 'TG_API_ID and TG_API_HASH are not set on the server (get them at https://my.telegram.org → API development tools)' };
    await this.cancel({ chatId });
    const client = this.clientFactory('');
    try {
      await client.connect();
      const r = await client.sendCode({ apiId: this.apiId, apiHash: this.apiHash }, phone);
      this.pending.set(chatId, { client, phone, hash: r.phoneCodeHash, meta, needPassword: false });
      return { viaApp: !!r.isCodeViaApp };
    } catch (e) {
      await client.disconnect().catch(() => {});
      return { error: (e.errorMessage || e.message) };
    }
  }

  async code({ chatId, code }) {
    const p = this.pending.get(chatId);
    if (!p) return { error: 'no login in progress — start with /addpublisher … -type account -phone …' };
    try {
      await p.client.invoke(new Api.auth.SignIn({ phoneNumber: p.phone, phoneCodeHash: p.hash, phoneCode: code }));
    } catch (e) {
      const m = e.errorMessage || e.message;
      if (m === 'SESSION_PASSWORD_NEEDED') { p.needPassword = true; return { needPassword: true }; }
      if (m === 'PHONE_CODE_INVALID') return { error: 'wrong code — send /code again' };
      await this.cancel({ chatId });
      return { error: m === 'PHONE_CODE_EXPIRED' ? 'the code expired (or Telegram cancelled it because it was shared without spaces) — start again' : m };
    }
    return this.finish(chatId, p);
  }

  async password({ chatId, password }) {
    const p = this.pending.get(chatId);
    if (!p || !p.needPassword) return { error: 'no password is expected now' };
    try {
      const srp = await p.client.invoke(new Api.account.GetPassword());
      await p.client.invoke(new Api.auth.CheckPassword({ password: await computeCheck(srp, password) }));
    } catch (e) {
      const m = e.errorMessage || e.message;
      if (m === 'PASSWORD_HASH_INVALID') return { error: 'wrong password — send /password again' };
      await this.cancel({ chatId });
      return { error: m };
    }
    return this.finish(chatId, p);
  }

  async finish(chatId, p) {
    const me = await p.client.getMe();
    const session = p.client.session.save();
    this.pending.delete(chatId);
    await p.client.disconnect().catch(() => {});
    return {
      done: true, session, meta: p.meta,
      me: { id: String(me.id), username: me.username || '', title: [me.firstName, me.lastName].filter(Boolean).join(' ') },
    };
  }

  async cancel({ chatId }) {
    const p = this.pending.get(chatId);
    if (!p) return { cancelled: false };
    this.pending.delete(chatId);
    await p.client.disconnect().catch(() => {});
    return { cancelled: true };
  }

  /** Terminates a session on Telegram (removed publisher or rejected login). */
  async logout({ key, session }) {
    let client = key ? this.clients.get(key) : null;
    if (key) this.clients.delete(key);
    if (!client && session) { client = this.clientFactory(session); await client.connect().catch(() => {}); }
    if (!client) return {};
    try { await client.invoke(new Api.auth.LogOut()); } catch (e) { this.logger.error('logout: ' + (e.errorMessage || e.message)); }
    await client.disconnect().catch(() => {});
    return {};
  }

  // ------------------------------- sending -------------------------------

  async client(key, session) {
    let c = this.clients.get(key);
    if (!c) {
      c = this.clientFactory(session);
      await c.connect();
      this.clients.set(key, c);
    }
    return c;
  }

  /** Only chats the account already has in its dialogs — it never joins or looks up strangers. */
  async resolve(c, chatId) {
    try { return await c.getInputEntity(Number(chatId)); } catch (e) { /* not cached yet */ }
    if (!c.__dialogsLoaded) {
      await c.getDialogs({ limit: 1000 });
      c.__dialogsLoaded = true;
      try { return await c.getInputEntity(Number(chatId)); } catch (e) { /* not a member */ }
    }
    const err = new Error('NOT_A_MEMBER: the account is not in this chat');
    err.errorMessage = 'NOT_A_MEMBER';
    throw err;
  }

  async sendOne(pub, session, call) {
    if (!session) return { ok: false, error_code: 401, description: 'no session for this account on the server — remove and add it again' };
    if (call.method !== 'sendMessage') return { ok: false, error_code: 400, description: 'account publishers can send text posts only' };
    try {
      const c = await this.client(pub.key, session);
      const peer = await this.resolve(c, call.payload.chat_id);
      const m = await c.sendMessage(peer, { message: call.payload.text, formattingEntities: toMtEntities(call.payload.entities) });
      return { ok: true, result: { message_id: m.id } };
    } catch (e) {
      return mapError(e);
    }
  }

  /** Sequential and paced; same response shape as a Bot API batch. */
  async sendBatch(pub, session, calls) {
    const out = [];
    for (let i = 0; i < calls.length; i++) {
      if (i) await this.sleep(this.delayMs);
      const r = await this.sendOne(pub, session, calls[i]);
      out.push(r);
      if (r.error_code === 429 || r.error_code === 401) { // stop hammering: report the rest as not sent
        for (let j = i + 1; j < calls.length; j++) out.push(Object.assign({}, r));
        break;
      }
    }
    return out;
  }

  async close() {
    for (const c of this.clients.values()) await c.disconnect().catch(() => {});
    this.clients.clear();
  }
}

module.exports = { Accounts, toMtEntities, mapError };
