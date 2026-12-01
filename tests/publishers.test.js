'use strict';
/** Publishers: registry commands, posting via bots/accounts, server-only setup (no Apps Script). */
const assert = require('assert');
const { createWorld, defaultChats, runner } = require('./lib/world');
const { t, run } = runner();
const HOUR = 3600e3;

/** Server-only world: no Apps Script at all; the server creates the sheets itself. */
async function serverOnly() {
  const w = createWorld(defaultChats());
  w.setNow(Date.UTC(2026, 10, 2, 9, 0));
  w.store.tz = 'America/New_York'; // a fresh sheet in someone's locale
  const srv = w.createServer();
  const b = srv.backend;
  const res = await srv.sheets.init({ timeZone: 'Europe/Kiev' });
  await b.controlTick();
  const say = async (text, extra) => { const u = w.tg.userSends(text, extra); await b.pollOnce(); return u; };
  const last = () => w.tg.adminMessages().slice(-1)[0] || '';
  w.tg.bots['111:AAA'] = { id: 111, is_bot: true, username: 'promo_bot', first_name: 'Promo' };
  w.tg.bots['222:BBB'] = { id: 222, is_bot: true, username: 'news_bot', first_name: 'News' };
  w.tg.users['+380501112233'] = { id: 5001, username: 'alice', title: 'Alice A', code: '12345', password: 'pw', chats: ['-1001', '-1002', '-1004'] };
  return { w, srv, b, say, last, created: res.created };
}

t('parseFlags_: positional + aliases', async () => {
  const { w } = await serverOnly();
  const P = w.gas.ctx;
  assert.deepEqual(JSON.parse(JSON.stringify(P.parseFlags_('@bot -g news -a passive', P.PUB_FLAGS || { g: 'group', a: 'activity' }))),
    { positional: ['@bot'], flags: { group: 'news', activity: 'passive' } });
  assert.throws(() => P.parseFlags_('@bot -x 1', { g: 'group' }), /Unknown flag/);
  assert.throws(() => P.parseFlags_('@bot -g', { g: 'group' }), /no value/);
});

t('server without Apps Script: creates all sheets, becomes active, sets the time zone', async () => {
  const { w, b, created, last } = await serverOnly();
  assert.deepEqual(created.sort(), ['Chats', 'Control', 'Jobs', 'Lists', 'Log', 'PublisherGroups', 'PublisherMembers', 'Publishers'].sort());
  assert.equal(w.store.tz, 'Europe/Kiev');
  assert.equal(b.active, true);
  assert.match(last(), /Server<\/b> is now handling/);
  assert.deepEqual(w.store.sheet('Publishers').rows[0], ['publisher', 'tg_id', 'username', 'type', 'status', 'title', 'added_at']);
});

t('publisher registry: groups, bots, accounts, edit, list', async () => {
  const { w, b, say, last } = await serverOnly();
  await say('/addpublishergroup promo');
  assert.match(last(), /Publisher group <b>promo<\/b> created/);
  await say('/addpublishergroup PROMO');
  assert.match(last(), /already exists/);
  await say('/addpublisher @promo_bot -token 111:AAA -g nogroup');
  assert.match(last(), /does not exist/);

  const u = await say('/addpublisher @promo_bot -token 111:AAA -g promo');
  assert.ok(w.tg.deleted.includes(u.message.message_id), 'the message with the token is deleted');
  assert.match(last(), /Publisher added[\s\S]*@promo_bot[\s\S]*bot · 🟢active[\s\S]*groups: promo 🟢active/);
  assert.equal(b.db.getKv('secret:bot:@promo_bot'), '111:AAA');
  assert.ok(!JSON.stringify(w.data('Publishers')).includes('111:AAA'), 'the token never reaches the sheet');

  await say('/addpublisher @promo_bot -token 111:AAA');
  assert.match(last(), /already exists/);
  await say('/addpublisher @other_bot -token 222:BBB');
  assert.match(last(), /belongs to @news_bot/);
  await say('/addpublisher @news_bot -token 999:BAD');
  assert.match(last(), /rejected the token/);
  await say('/addpublisher @news_bot');
  assert.match(last(), /needs its token/);
  await say('/addpublisher @news_bot -token 222:BBB -a passive');
  assert.match(last(), /@news_bot[\s\S]*⚪️passive[\s\S]*groups: —/);

  // account login: phone → code (with spaces) → 2FA password
  await say('/addpublisher @alice -type account -phone +380501112233');
  assert.match(last(), /login code[\s\S]*\/code 1 2 3 4 5/);
  const c1 = await say('/code 9 9 9 9 9');
  assert.match(last(), /wrong code/);
  const c2 = await say('/code 1 2 3 4 5');
  assert.match(last(), /two-step verification/);
  const c3 = await say('/password pw');
  assert.match(last(), /Account publisher added[\s\S]*👤 <b>@alice<\/b> — Alice A[\s\S]*account · 🟢active/);
  [c1, c2, c3].forEach((x) => assert.ok(w.tg.deleted.includes(x.message.message_id), 'codes/passwords are deleted'));
  assert.equal(b.db.getKv('secret:account:@alice'), 'session-of-5001');

  // a login for a different account than announced is rejected
  w.tg.users['+380509999999'] = { id: 6001, username: 'bob', title: 'Bob', code: '11111', chats: [] };
  await say('/addpublisher @carol -type account -phone +380509999999');
  await say('/code 11111');
  assert.match(last(), /Logged in as @bob, but you were adding @carol/);
  assert.ok(w.accounts.loggedOut.includes('session-of-6001'));

  // edit: membership with its own status, global status, ungroup
  await say('/editpublisher @news_bot -g promo -a passive');
  assert.match(last(), /added to promo \(passive\)/);
  await say('/editpublisher @alice -g promo');
  await say('/editpublisher @news_bot -a active');
  assert.match(last(), /global status: active[\s\S]*promo ⚪️passive/);
  await say('/listpublishergroups');
  assert.match(last(), /promo<\/b> — members: 3 \(posting: 2\)/);
  await say('/addpublishergroup vip');
  await say('/editpublisher @alice -g vip -a passive');
  await say('/listpublishers');
  assert.match(last(), /Publishers \(3\)[\s\S]*@alice[\s\S]*groups: promo 🟢active, vip ⚪️passive/);
  await say('/editpublisher @alice -ungroup vip');
  assert.match(last(), /removed from vip/);
  await say('/editpublisher @alice');
  assert.match(last(), /Usage/);

  // sheet mirror: memberships are rows, publishers have no secrets
  assert.equal(w.data('PublisherMembers').length, 3);
  assert.deepEqual(w.data('Publishers').map((r) => [r[0], r[3], r[4]]), [['@promo_bot', 'bot', 'active'], ['@news_bot', 'bot', 'active'], ['@alice', 'account', 'active']]);
});

t('posting through a publisher group: each chat once, spread and rotated over active publishers', async () => {
  const { w, b, say, last } = await serverOnly();
  for (const c of ['/addpublishergroup promo', '/addpublisher @promo_bot -token 111:AAA -g promo', '/addpublisher @news_bot -token 222:BBB',
    '/editpublisher @news_bot -g promo -a passive', '/addlist l', '/addchat -1001 -1002 -1004 l']) await say(c);
  await say('/addpublisher @alice -type account -phone +380501112233'); await say('/code 12345'); await say('/password pw');
  await say('/editpublisher @alice -g promo');

  await say('/post hello -list l -start now -regularity 1h -pgroup promo');
  assert.match(last(), /From: publisher group <b>promo<\/b> \(2 posting\)/);
  w.advance(1000); await b.schedOnce();
  let sent = w.tg.sent.filter((s) => s.text === 'hello');
  assert.equal(sent.length, 3, 'each chat exactly once');
  assert.deepEqual(sent.map((s) => s.chat_id + ' ' + s.via).sort(), ['-1001 @promo_bot', '-1002 @alice', '-1004 @promo_bot']);
  assert.ok(!sent.some((s) => s.via === '@news_bot' || s.via === 'main'), 'passive member and main bot do not post');
  const log = w.data('Log');
  assert.deepEqual(log.map((r) => r[11]).sort(), ['@alice', '@promo_bot', '@promo_bot']);

  w.advance(HOUR); await b.schedOnce(); // rotation: run 2 starts with the next publisher
  sent = w.tg.sent.filter((s) => s.text === 'hello').slice(3);
  assert.deepEqual(sent.map((s) => s.chat_id + ' ' + s.via).sort(), ['-1001 @alice', '-1002 @promo_bot', '-1004 @alice']);

  // a passive publisher stops posting; the remaining one takes all chats
  await say('/editpublisher @promo_bot -a passive');
  w.advance(HOUR); await b.schedOnce();
  sent = w.tg.sent.filter((s) => s.text === 'hello').slice(6);
  assert.deepEqual(sent.map((s) => s.via), ['@alice', '@alice', '@alice']);

  // account not in a chat → reported once with the publisher name
  w.tg.users['+380501112233'].chats = ['-1001'];
  w.advance(HOUR); await b.schedOnce();
  assert.match(w.tg.adminMessages().join('\n'), /not delivered to 2 of 3[\s\S]*via @alice — 403 NOT_A_MEMBER/);

  // nobody active → slot skipped with a notice
  await say('/editpublisher @alice -a passive');
  w.advance(HOUR); await b.schedOnce();
  assert.match(last(), /slot skipped — no active publishers/);
});

t('single publisher, media rules, removal stops jobs, removing a group keeps publishers', async () => {
  const { w, b, say, last } = await serverOnly();
  for (const c of ['/addpublishergroup promo', '/addpublisher @promo_bot -token 111:AAA -g promo', '/addlist l', '/addchat -1001 l']) await say(c);
  await say('/addpublisher @alice -type account -phone +380501112233'); await say('/code 12345'); await say('/password pw');
  await say('/editpublisher @alice -g promo');

  await say('/post -list l -publisher @alice', { text: '/post -list l -publisher @alice', reply_to_message: { message_id: 7 } });
  assert.match(last(), /Account publishers can send text posts only/);
  await say(undefined, { caption: '/post pic -list l -pgroup promo', photo: [{}] });
  assert.match(last(), /accounts are skipped for media posts/);
  w.advance(1000); await b.schedOnce();
  const media = w.tg.sent.filter((s) => s.method === 'copyMessage');
  assert.equal(media.length, 1); assert.equal(media[0].via, '@promo_bot');

  await say('/post solo -list l -start now -regularity 1h -publisher @alice');
  assert.match(last(), /From: publisher <b>@alice<\/b>/);
  w.advance(1000); await b.schedOnce();
  assert.equal(w.tg.sent.filter((s) => s.text === 'solo')[0].via, '@alice');
  await say('/jobs');
  assert.match(last(), /from @alice/);

  await say('/post grp -list l -start now -regularity 1h -pgroup promo');
  await say('/removepublisher @alice');
  assert.match(last(), /Publisher <b>@alice<\/b> deleted\. Removed from groups: 1, jobs stopped: 1/);
  assert.equal(b.db.getKv('secret:account:@alice'), null);
  assert.ok(w.accounts.loggedOut.includes('@alice'));

  await say('/removepublishergroup promo');
  assert.match(last(), /deleted \(publishers are kept\)\. Memberships removed: 1, jobs stopped: 1/);
  await say('/listpublishers');
  assert.match(last(), /Publishers \(1\)[\s\S]*@promo_bot[\s\S]*groups: —/);
  await say('/listpublishergroups');
  assert.match(last(), /No publisher groups yet/);
});

t('Apps Script: registry is readable, secrets/posting need the server', async () => {
  const w = createWorld(defaultChats());
  w.setNow(Date.UTC(2026, 10, 2, 9, 0));
  w.gas.setup();
  const say = (text) => { w.gas.doPost({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: 1, chat: { id: 42, type: 'private' }, from: { id: 42 }, text } }); return w.tg.adminMessages().slice(-1)[0]; };
  w.tg.bots['111:AAA'] = { id: 111, is_bot: true, username: 'promo_bot', first_name: 'Promo' };
  assert.match(say('/addpublishergroup promo'), /created/);
  assert.match(say('/addpublisher @promo_bot -token 111:AAA'), /only on the server backend/);
  assert.match(say('/addpublisher @alice -type account -phone +380501112233'), /only on the server backend/);
  assert.match(say('/listpublishergroups'), /promo<\/b> — members: 0/);
  assert.match(say('/listpublishers'), /No publishers yet/);
  assert.deepEqual(w.gas.ctx.__errors, []);
});

t('accounts adapter (GramJS): entities, error mapping, membership-only resolving, pacing', async () => {
  const { Accounts, toMtEntities, mapError } = require('../server/src/accounts');
  const ents = toMtEntities([{ type: 'bold', offset: 0, length: 5 }, { type: 'text_link', offset: 6, length: 4, url: 'https://x.y' }, { type: 'unknown', offset: 0, length: 1 }]);
  assert.equal(ents.length, 2);
  assert.equal(ents[0].className, 'MessageEntityBold');
  assert.equal(ents[1].url, 'https://x.y');
  assert.deepEqual(mapError({ seconds: 42, message: 'A wait of 42 seconds is required (FLOOD)' }).parameters, { retry_after: 42 });
  assert.equal(mapError({ errorMessage: 'CHAT_WRITE_FORBIDDEN' }).error_code, 403);
  assert.equal(mapError({ errorMessage: 'AUTH_KEY_UNREGISTERED' }).error_code, 401);

  const sent = [], slept = [];
  let dialogsLoaded = 0;
  const stub = () => ({
    connect: async () => {}, disconnect: async () => {},
    getInputEntity: async (id) => { if (!dialogsLoaded || id === -1009) throw new Error('not cached'); return { id }; },
    getDialogs: async () => { dialogsLoaded++; },
    sendMessage: async (peer, opts) => { sent.push([peer.id, opts.message, opts.formattingEntities.length]); return { id: 500 + sent.length }; },
  });
  const acc = new Accounts({ apiId: 1, apiHash: 'h', delayMs: 3000, clientFactory: stub, sleep: async (ms) => { slept.push(ms); } });
  const calls = [-1001, -1009, -1002].map((id) => ({ method: 'sendMessage', payload: { chat_id: String(id), text: 'hi', entities: [{ type: 'italic', offset: 0, length: 2 }] } }));
  calls.push({ method: 'copyMessage', payload: { chat_id: '-1001' } });
  const r = await acc.sendBatch({ key: '@alice' }, 'sess', calls);
  assert.deepEqual(r.map((x) => x.ok ? x.result.message_id : x.error_code), [501, 403, 502, 400]);
  assert.match(r[1].description, /NOT_A_MEMBER/);
  assert.equal(dialogsLoaded, 1, 'dialogs are loaded once, never joins/looks up strangers');
  assert.deepEqual(slept, [3000, 3000, 3000]);
  assert.deepEqual(sent, [[-1001, 'hi', 1], [-1002, 'hi', 1]]);
  assert.match((await acc.sendBatch({ key: '@x' }, null, calls.slice(0, 1)))[0].description, /no session/);
  assert.match((await new Accounts({}).start({ chatId: 1, phone: '+1' })).error, /TG_API_ID/);
});

run();
