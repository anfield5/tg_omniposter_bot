/**
 * ============================== PUBLISHERS ==============================
 * Extra senders for posts: other bots (by token) and user accounts (MTProto login).
 *
 *   Publishers        publisher (key), tg_id, username, type bot|account, status active|passive, title
 *   PublisherGroups   group_name
 *   PublisherMembers  group_name, publisher, status active|passive   (one publisher → many groups)
 *
 * A publisher posts for a group only if BOTH its global status and its membership status are "active".
 * Secrets (bot tokens, account sessions) are kept only in the server's SQLite, never in the sheet.
 * Posting through publishers therefore works on the server backend only.
 */

const PUB_FLAGS = {
  g: 'group', group: 'group', a: 'activity', activity: 'activity', t: 'type', type: 'type',
  token: 'token', phone: 'phone', ungroup: 'ungroup',
};

/** Canonical publisher key: "@username" (lower case) or the numeric Telegram ID. */
function pubKeyOf_(username, id) { return username ? '@' + lc_(String(username).replace(/^@/, '')) : String(id); }

function normalizePubRef_(s) {
  s = String(s || '').trim();
  let m = s.match(/t\.me\/([A-Za-z][A-Za-z0-9_]{3,})/i);
  if (m) return { username: m[1] };
  if (/^\d{3,}$/.test(s)) return { id: s };
  m = s.match(/^@?([A-Za-z][A-Za-z0-9_]{3,})$/);
  if (m) return { username: m[1] };
  throw new UserError('Invalid publisher "' + esc_(s) + '". Use <code>@username</code> or a numeric ID.');
}

function refLabel_(r) { return r.username ? '@' + r.username : r.id; }

function findPublisher_(ref) {
  const r = typeof ref === 'string' ? normalizePubRef_(ref) : ref;
  return rows_('publishers').filter(function (p) {
    if (r.id) return String(p.tg_id) === r.id || p.publisher === r.id;
    return lc_(p.username || '') === lc_(r.username) || p.publisher === '@' + lc_(r.username);
  })[0] || null;
}

function requirePublisher_(ref) {
  const p = findPublisher_(ref);
  if (!p) throw new UserError('Publisher <code>' + esc_(ref) + '</code> not found. See /listpublishers');
  return p;
}

function validatePGroupName_(s) {
  s = String(s || '').trim();
  if (!s) throw new UserError('Specify a publisher group name');
  if (!/^[\p{L}\p{N}_.\-]{1,64}$/u.test(s)) throw new UserError('Group name: a single word (letters, digits, _ . -), up to 64 characters');
  return s;
}

function findPGroup_(name) {
  const n = lc_(name);
  return rows_('pgroups').filter(function (g) { return lc_(g.group_name) === n; })[0] || null;
}

function requirePGroup_(name) {
  const g = findPGroup_(validatePGroupName_(name));
  if (!g) throw new UserError('Publisher group "' + esc_(name) + '" does not exist. Create it: <code>/addpublishergroup ' + esc_(name) + '</code>');
  return g;
}

function validateActivity_(v) {
  const s = lc_(v || '');
  if (s === 'active' || s === 'on') return 'active';
  if (s === 'passive' || s === 'off' || s === 'inactive') return 'passive';
  throw new UserError('Activity must be <code>active</code> or <code>passive</code>');
}

function membershipsOf_(key) { return rows_('pmembers').filter(function (m) { return m.publisher === key; }); }
function membersOf_(group) { return rows_('pmembers').filter(function (m) { return lc_(m.group_name) === lc_(group); }); }

function secretKey_(pub) { return pub.type + ':' + pub.publisher; }

function requireServer_(what) {
  if (PLATFORM.name !== 'server') {
    throw new UserError(what + ' work only on the server backend (secrets are stored only there). Use <code>/switch server</code> first.');
  }
}

/** Stops live jobs that post through a deleted publisher / group. Returns the count. */
function stopJobsFor_(publisherField, reason) {
  let n = 0;
  readJobs_().forEach(function (j) {
    if (isLive_(j) && lc_(j.publisher || '') === lc_(publisherField)) { j.status = 'stopped'; j.last_error = reason; saveJob_(j); n++; }
  });
  if (n) invalidateSchedule_();
  return n;
}

function statusIcon_(s) { return s === 'active' ? '🟢' : '⚪️'; }

function describePublisher_(p) {
  const groups = membershipsOf_(p.publisher).map(function (m) { return esc_(m.group_name) + ' ' + statusIcon_(m.status) + m.status; });
  return (p.type === 'bot' ? '🤖' : '👤') + ' <b>' + esc_(p.publisher) + '</b>' + (p.title ? ' — ' + esc_(p.title) : '') +
    '\n   ' + p.type + ' · ' + statusIcon_(p.status) + p.status + ' · id <code>' + esc_(p.tg_id) + '</code>' +
    '\n   groups: ' + (groups.length ? groups.join(', ') : '—');
}

// ------------------------------- commands -------------------------------

function* cmdAddPublisherE_(msg, args) {
  const p = parseFlags_(args, PUB_FLAGS);
  if (p.flags.token) yield* tgE_('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id }); // never keep a token in the chat
  if (p.positional.length !== 1) {
    throw new UserError('Usage:\n<code>/addpublisher @some_bot -token 123:ABC [-g group] [-a active|passive]</code>\n' +
      '<code>/addpublisher @myaccount -type account -phone +380XXXXXXXXX [-g group]</code>');
  }
  if (p.flags.ungroup) throw new UserError('<code>-ungroup</code> is only for /editpublisher');
  const ref = normalizePubRef_(p.positional[0]);
  if (findPublisher_(ref)) throw new UserError('Publisher ' + esc_(refLabel_(ref)) + ' already exists. Change it with /editpublisher');
  const type = p.flags.type ? lc_(p.flags.type) : p.flags.token ? 'bot' : (ref.username && /bot$/i.test(ref.username) ? 'bot' : 'account');
  if (type !== 'bot' && type !== 'account') throw new UserError('Type must be <code>bot</code> or <code>account</code>');
  const status = p.flags.activity ? validateActivity_(p.flags.activity) : 'active';
  const group = p.flags.group ? requirePGroup_(p.flags.group).group_name : '';

  if (type === 'bot') {
    if (!p.flags.token) throw new UserError('A bot publisher needs its token from @BotFather:\n<code>/addpublisher ' + esc_(refLabel_(ref)) + ' -token 123456:ABC…</code>\n(the message is deleted right away)');
    requireServer_('Bot publishers');
    const r = yield* tgWithTokenE_(p.flags.token, 'getMe');
    if (!r.ok) throw new UserError('Telegram rejected the token: ' + esc_(r.description));
    const me = r.result;
    if (String(me.id) === String(getBotId_())) throw new UserError('This is the main bot itself — it already posts by default');
    if ((ref.username && lc_(me.username) !== lc_(ref.username)) || (ref.id && String(me.id) !== ref.id)) {
      throw new UserError('This token belongs to @' + esc_(me.username) + ', not ' + esc_(refLabel_(ref)));
    }
    const pub = { publisher: pubKeyOf_(me.username, me.id), tg_id: String(me.id), username: me.username || '', type: 'bot', status: status, title: me.first_name || '', added_at: Date.now() };
    yield* secretE_('set', secretKey_(pub), p.flags.token);
    savePublisher_(pub, group);
    yield* replyE_(msg.chat.id, '✅ Publisher added (your message with the token was deleted)\n' + describePublisher_(findPublisher_(pub.publisher)) +
      '\n\nAdd @' + esc_(me.username) + ' to the chats it should post in (in channels: admin with "Post messages").');
    return;
  }

  requireServer_('Account publishers');
  if (!p.flags.phone) throw new UserError('An account publisher logs in with its phone number:\n<code>/addpublisher ' + esc_(refLabel_(ref)) + ' -type account -phone +380XXXXXXXXX</code>');
  const phone = '+' + String(p.flags.phone).replace(/\D/g, '');
  if (phone.length < 8) throw new UserError('Invalid phone number');
  const res = yield* accountE_('start', { chatId: msg.chat.id, phone: phone, meta: { ref: ref, status: status, group: group } });
  if (res.error) throw new UserError('Login failed: ' + esc_(res.error));
  yield* replyE_(msg.chat.id, '📲 Telegram sent a login code to ' + esc_(phone) + (res.viaApp ? ' (in the Telegram app of that account)' : ' (by SMS)') + '.\n' +
    'Send it here <b>with spaces</b>, e.g. <code>/code 1 2 3 4 5</code> — otherwise Telegram cancels a code that is shared in a chat.\n' +
    '/cancel to abort.');
}

function savePublisher_(pub, group) {
  withLock_(function () {
    if (findPublisher_(pub.publisher)) throw new UserError('Publisher ' + esc_(pub.publisher) + ' already exists');
    insert_('publishers', [pub]);
    if (group) insert_('pmembers', [{ group_name: group, publisher: pub.publisher, status: 'active', added_at: Date.now() }]);
  });
}

function* cmdCodeE_(msg, args) {
  yield* tgE_('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
  const code = String(args || '').replace(/\D/g, '');
  if (!code) throw new UserError('Usage: <code>/code 1 2 3 4 5</code>');
  yield* finishAccountLoginE_(msg, yield* accountE_('code', { chatId: msg.chat.id, code: code }));
}

function* cmdPasswordE_(msg, args) {
  yield* tgE_('deleteMessage', { chat_id: msg.chat.id, message_id: msg.message_id });
  if (!args) throw new UserError('Usage: <code>/password YOUR_2FA_PASSWORD</code>');
  yield* finishAccountLoginE_(msg, yield* accountE_('password', { chatId: msg.chat.id, password: args }));
}

function* cmdCancelE_(msg) {
  const res = yield* accountE_('cancel', { chatId: msg.chat.id });
  yield* replyE_(msg.chat.id, res.cancelled ? '✖️ Login cancelled.' : 'Nothing to cancel.');
}

function* finishAccountLoginE_(msg, res) {
  if (res.error) throw new UserError('Login failed: ' + esc_(res.error));
  if (res.needPassword) {
    yield* replyE_(msg.chat.id, '🔐 This account has two-step verification. Send <code>/password YOUR_PASSWORD</code> (the message is deleted right away).');
    return;
  }
  const me = res.me, meta = res.meta;
  if ((meta.ref.username && lc_(me.username || '') !== lc_(meta.ref.username)) || (meta.ref.id && String(me.id) !== meta.ref.id)) {
    yield* accountE_('logout', { session: res.session });
    throw new UserError('Logged in as ' + esc_(me.username ? '@' + me.username : me.id) + ', but you were adding ' + esc_(refLabel_(meta.ref)) + '. Login cancelled.');
  }
  const pub = { publisher: pubKeyOf_(me.username, me.id), tg_id: String(me.id), username: me.username || '', type: 'account', status: meta.status, title: me.title || '', added_at: Date.now() };
  yield* secretE_('set', secretKey_(pub), res.session);
  savePublisher_(pub, meta.group);
  yield* replyE_(msg.chat.id, '✅ Account publisher added\n' + describePublisher_(findPublisher_(pub.publisher)) +
    '\n\nIt can post only to chats it is a member of, and only text posts. It sends slowly (one message every ' +
    Math.round(CFG.ACCOUNT_SEND_DELAY_MS / 1000) + ' s) to avoid Telegram limits.');
}

function* cmdEditPublisherE_(msg, args) {
  const p = parseFlags_(args, PUB_FLAGS);
  if (p.positional.length !== 1 || (!p.flags.group && !p.flags.activity && !p.flags.ungroup) || p.flags.token || p.flags.phone || p.flags.type) {
    throw new UserError('Usage:\n<code>/editpublisher @name -a active|passive</code> — global status\n' +
      '<code>/editpublisher @name -g group [-a active|passive]</code> — add to a group / set status in it\n' +
      '<code>/editpublisher @name -ungroup group</code> — remove from a group');
  }
  const changes = [];
  const pub = withLock_(function () {
    const pub = requirePublisher_(p.positional[0]);
    const activity = p.flags.activity ? validateActivity_(p.flags.activity) : null;
    if (p.flags.ungroup) {
      const g = requirePGroup_(p.flags.ungroup);
      const m = membershipsOf_(pub.publisher).filter(function (x) { return lc_(x.group_name) === lc_(g.group_name); });
      if (!m.length) throw new UserError(esc_(pub.publisher) + ' is not in group "' + esc_(g.group_name) + '"');
      remove_('pmembers', m);
      changes.push('removed from ' + esc_(g.group_name));
    }
    if (p.flags.group) {
      const g = requirePGroup_(p.flags.group);
      const m = membershipsOf_(pub.publisher).filter(function (x) { return lc_(x.group_name) === lc_(g.group_name); })[0];
      if (!m) {
        insert_('pmembers', [{ group_name: g.group_name, publisher: pub.publisher, status: activity || 'active', added_at: Date.now() }]);
        changes.push('added to ' + esc_(g.group_name) + ' (' + (activity || 'active') + ')');
      } else if (activity) {
        m.status = activity; update_('pmembers', m);
        changes.push(esc_(g.group_name) + ': ' + activity);
      } else {
        changes.push('already in ' + esc_(g.group_name));
      }
    } else if (activity) {
      pub.status = activity; update_('publishers', pub);
      changes.push('global status: ' + activity);
    }
    invalidateSchedule_();
    return pub;
  });
  yield* replyE_(msg.chat.id, '✏️ ' + changes.join('; ') + '\n' + describePublisher_(findPublisher_(pub.publisher)));
}

function* cmdRemovePublisherE_(msg, args) {
  if (!args) throw new UserError('Usage: <code>/removepublisher @name</code>');
  const res = withLock_(function () {
    const pub = requirePublisher_(args.trim());
    const m = membershipsOf_(pub.publisher);
    remove_('pmembers', m);
    remove_('publishers', [pub]);
    return { pub: pub, groups: m.length, stopped: stopJobsFor_('pub:' + pub.publisher, 'publisher deleted') };
  });
  if (PLATFORM.name === 'server') {
    yield* secretE_('del', secretKey_(res.pub));
    if (res.pub.type === 'account') yield* accountE_('logout', { key: res.pub.publisher });
  }
  yield* replyE_(msg.chat.id, '🗑 Publisher <b>' + esc_(res.pub.publisher) + '</b> deleted. Removed from groups: ' + res.groups +
    ', jobs stopped: ' + res.stopped + (PLATFORM.name === 'server' ? '' : '\n⚠️ Its token/session stays on the server until you delete it there too.'));
}

function* cmdAddPGroupE_(msg, args) {
  const name = validatePGroupName_(args);
  withLock_(function () {
    if (findPGroup_(name)) throw new UserError('Publisher group "' + esc_(name) + '" already exists');
    insert_('pgroups', [{ group_name: name, created_at: Date.now() }]);
  });
  yield* replyE_(msg.chat.id, '✅ Publisher group <b>' + esc_(name) + '</b> created.\nAdd publishers: <code>/editpublisher @name -g ' + esc_(name) + '</code>');
}

function* cmdRemovePGroupE_(msg, args) {
  const name = validatePGroupName_(args);
  const res = withLock_(function () {
    const g = requirePGroup_(name);
    const m = membersOf_(g.group_name);
    remove_('pmembers', m);
    remove_('pgroups', [g]);
    return { members: m.length, stopped: stopJobsFor_('grp:' + g.group_name, 'publisher group deleted') };
  });
  yield* replyE_(msg.chat.id, '🗑 Publisher group <b>' + esc_(name) + '</b> deleted (publishers are kept). Memberships removed: ' + res.members + ', jobs stopped: ' + res.stopped);
}

function* cmdListPublishersE_(msg) {
  const pubs = rows_('publishers');
  if (!pubs.length) { yield* replyE_(msg.chat.id, 'No publishers yet. Add one: <code>/addpublisher @some_bot -token …</code>'); return; }
  const lines = [];
  for (let i = 0; i < pubs.length; i++) {
    let line = describePublisher_(pubs[i]);
    if (PLATFORM.name === 'server' && !(yield* secretE_('get', secretKey_(pubs[i])))) {
      line += '\n   ⚠️ no ' + (pubs[i].type === 'bot' ? 'token' : 'session') + ' on the server — remove and add it again';
    }
    lines.push(line);
  }
  yield* replyE_(msg.chat.id, '<b>Publishers (' + pubs.length + '):</b>\n' + lines.join('\n'));
}

function* cmdListPGroupsE_(msg) {
  const groups = rows_('pgroups');
  if (!groups.length) { yield* replyE_(msg.chat.id, 'No publisher groups yet. Create one: <code>/addpublishergroup name</code>'); return; }
  yield* replyE_(msg.chat.id, '<b>Publisher groups:</b>\n' + groups.map(function (g) {
    const m = membersOf_(g.group_name);
    const active = activeGroupPublishers_(g.group_name).length;
    return '• <b>' + esc_(g.group_name) + '</b> — members: ' + m.length + ' (posting: ' + active + ')';
  }).join('\n'));
}

// ------------------------------ posting ------------------------------

/** Publishers of a group that will actually post: active globally AND active in the group. */
function activeGroupPublishers_(group) {
  const pubs = {};
  rows_('publishers').forEach(function (p) { pubs[p.publisher] = p; });
  return membersOf_(group)
    .filter(function (m) { return m.status === 'active' && pubs[m.publisher] && pubs[m.publisher].status === 'active'; })
    .map(function (m) { return pubs[m.publisher]; });
}

/** "pub:@x" | "grp:name" from /post flags; validates and returns {field, label, count, warnings}. */
function resolvePostPublisher_(spec, kind) {
  if (!spec) return null;
  const warnings = [];
  let field, label, pubs;
  if (spec.type === 'pub') {
    const p = requirePublisher_(spec.value);
    field = 'pub:' + p.publisher; label = 'publisher <b>' + esc_(p.publisher) + '</b>'; pubs = [p];
    if (p.status !== 'active') warnings.push('the publisher is passive — the job waits until it is active');
  } else {
    const g = requirePGroup_(spec.value);
    field = 'grp:' + g.group_name;
    pubs = activeGroupPublishers_(g.group_name);
    label = 'publisher group <b>' + esc_(g.group_name) + '</b> (' + pubs.length + ' posting)';
    if (!pubs.length) warnings.push('no active publishers in the group yet');
  }
  if (kind !== 'text') {
    if (spec.type === 'pub' && pubs[0].type === 'account') throw new UserError('Account publishers can send text posts only');
    if (pubs.some(function (p) { return p.type === 'account'; })) warnings.push('accounts are skipped for media posts — only bots will post it');
  }
  if (PLATFORM.name !== 'server') warnings.push('publishers post only when the server backend is active');
  return { field: field, label: label, warnings: warnings };
}

/**
 * Publishers for one run of a job. → null (main bot) | {pubs:[…]} | {stop:'reason'} | {skip:'reason'}
 */
function jobPublishers_(job) {
  if (!job.publisher) return null;
  const i = job.publisher.indexOf(':');
  const kind = job.publisher.slice(0, i), name = job.publisher.slice(i + 1);
  let pubs;
  if (kind === 'pub') {
    const p = findPublisher_(name);
    if (!p) return { stop: 'publisher ' + name + ' was deleted' };
    pubs = p.status === 'active' ? [p] : [];
  } else {
    if (!findPGroup_(name)) return { stop: 'publisher group ' + name + ' was deleted' };
    pubs = activeGroupPublishers_(name);
  }
  if (job.kind !== 'text') pubs = pubs.filter(function (p) { return p.type === 'bot'; });
  if (!pubs.length) return { skip: 'no active publishers' + (job.kind !== 'text' ? ' (bots) for a media post' : '') };
  return { pubs: pubs };
}

/** Executes calls as a publisher, in batches (accounts are paced by the server itself). */
function* pubBatchChunkedE_(pub, calls) {
  let out = [];
  const ref = { key: pub.publisher, type: pub.type, tg_id: pub.tg_id };
  for (let i = 0; i < calls.length; i += CFG.SEND_BATCH) {
    if (i) yield* sleepE_(CFG.BATCH_PAUSE_MS);
    out = out.concat(yield* pubBatchE_(ref, calls.slice(i, i + CFG.SEND_BATCH)));
  }
  return out;
}
