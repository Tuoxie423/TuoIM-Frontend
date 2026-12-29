const test = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, ok, deferred } = require('./harness.cjs');

const friend = { uid: 7, name: 'C' };
const groups = [{ room_id: 11, name: 'G1' }, { room_id: 22, name: 'G2' }];
const members = [{ uid: 1, role: 1 }, { uid: 9, role: 3, name: 'M' }];
const loginB = "logout(); token='UB'; currentUser={ID:2}; await enterChat();";

function normal({ path, token }) {
    if (path === '/friend/list') return ok([friend]);
    if (path === '/group/list') return ok(groups);
    if (path === '/friend/unreadNum') return ok(0);
    if (path === '/room/get_or_create') return ok({ room_id: token === 'Bearer UA' ? 101 : 202 });
    if (path.startsWith('/group/members')) return ok(members);
    if (path.startsWith('/chat/history')) return ok({ list: [], has_more: false });
    return { code: 400, msg: 'unexpected ' + path };
}

test('账号 A 的迟到历史和好友列表不会写入 B 的同名会话或复用到 B 的请求', async () => {
    const history = deferred(), started = deferred(), friends = deferred();
    const app = makeApp(call => {
        if (call.path === '/friend/list' && call.token === 'Bearer UA') return friends.promise;
        if (call.path.startsWith('/chat/history?room_id=101')) {
            started.resolve();
            return history.promise;
        }
        return normal(call);
    });
    const a = app.run("await Promise.all([loadFriends(), openChat({uid:7,name:'C'})]);");
    await started.promise;
    const b = app.run(loginB + 'await openChat(friends[0]);');
    assert.equal(app.calls[0].signal.aborted, true);
    assert.ok(app.calls.some(c => c.path === '/friend/list' && c.token === 'Bearer UB'));
    await b;
    friends.resolve(ok([{ uid: 8, name: 'A only' }]));
    history.resolve(ok({ list: [{ id: '1', room_id: 101, from_user_id: 7, content: 'A secret' }] }));
    await a;
    assert.equal(await app.run('return friends[0].uid;'), 7);
    assert.equal(await app.run('return currentChat.roomID;'), 202);
    assert.equal(await app.run("return messages['friend:7'].length;"), 0);
    assert.equal(app.dom['message-list'].children.length, 0);
});

test('换号时中止头像和聊天图片上传，旧的 401 不会让新账号退出', async () => {
    const upload = deferred(), info = deferred();
    const app = makeApp(call => {
        if (call.path === '/file/upload') return upload.promise;
        if (call.path === '/users/info') return info.promise;
        return normal(call);
    });
    await app.run('await openChat({uid:7});');
    const old = [app.upload('image-input'), app.upload('avatar-input'), app.run('await openProfile();')];
    await app.run(loginB);
    upload.resolve(ok({ url: '/upload/old.jpg' }));
    info.resolve({ status: 401, code: 40101 });
    await Promise.all(old);
    assert.equal(await app.run('return token;'), 'UB');
    assert.ok(!app.calls.some(c => c.method === 'PUT' || c.path.endsWith('/send')));
    assert.equal(app.dom['profile-modal'].classList.contains('hidden'), true);
    assert.deepEqual(app.alerts, []);
});

test('好友聊天选图后切到群，图片仍发给原好友，不清空新会话草稿', async () => {
    const upload = deferred();
    const app = makeApp(call => {
        if (call.path === '/file/upload') return upload.promise;
        if (call.path === '/chat/send') return ok({ ...call.body, room_id: 101, id: '1', from_user_id: 1 });
        return normal(call);
    });
    await app.run('await enterChat(); await openChat(friends[0]);');
    const pending = app.upload('image-input');
    await app.run('await openGroupChat(groups[0]);');
    app.dom['message-input'].value = 'draft';
    upload.resolve(ok({ url: '/upload/photo.jpg' }));
    await pending;
    const sends = app.calls.filter(c => c.path.endsWith('/send'));
    assert.equal(sends.length, 1);
    assert.equal(sends[0].path, '/chat/send');
    assert.deepEqual(sends[0].body, { to_user_id: 7, content: '/upload/photo.jpg', type: 2 });
    assert.equal(app.dom['message-input'].value, 'draft');
    assert.equal(app.dom['message-list'].children.length, 0);
    assert.equal(await app.run("return messages['friend:7'][0].id;"), '1');
});

test('群头像上传绑定原群，切到新群后不修改新群', async () => {
    const upload = deferred();
    const app = makeApp(call => {
        if (call.path === '/file/upload') return upload.promise;
        if (call.path === '/group/update') return ok(null);
        return normal(call);
    });
    await app.run('await enterChat(); await openGroupChat(groups[0]); await openGroupMembers();');
    const pending = app.upload('group-avatar-input');
    await app.run('closeGroupSettings(); await openGroupChat(groups[1]);');
    upload.resolve(ok({ url: '/upload/old-group.jpg' }));
    await pending;
    assert.deepEqual(app.calls.filter(c => c.path === '/group/update').map(c => c.body.room_id), [11]);
    assert.equal(await app.run('return currentChat.id;'), 22);
});

test('切群后丢弃旧群成员响应，旧的踢人和加人按钮失效，新群操作仍有效', async () => {
    const pending = deferred();
    let delay = false;
    const app = makeApp(call => {
        if (delay && call.path === '/group/members?room_id=11') return pending.promise;
        if (call.path === '/group/remove' || call.path === '/group/add') return ok(null);
        return normal(call);
    });
    await app.run('await enterChat(); await openGroupChat(groups[0]); await openGroupMembers(); openAddMember();');
    const kick = () => app.dom['group-members-list'].children[1].children[0].onclick;
    const add = () => app.dom['add-member-friend-list'].children[0].children[0].onclick;
    const oldKick = kick(), oldAdd = add();
    delay = true;
    const request = app.run('closeGroupSettings(); await openGroupMembers();');
    await app.run('await openGroupChat(groups[1]);');
    pending.resolve(ok(members));
    await request;
    assert.equal(app.dom['group-members-modal'].classList.contains('hidden'), true);
    await app.run('await openGroupMembers(); openAddMember();');
    await oldKick();
    await oldAdd();
    const changes = () => app.calls.filter(c => ['/group/add', '/group/remove'].includes(c.path));
    assert.equal(changes().length, 0);
    await add()();
    await kick()();
    assert.deepEqual(changes().map(c => c.body), [{ room_id: 22, target_uid: 7 }, { room_id: 22, target_uid: 9 }]);
});

test('发出消息后切换会话，原请求完成不覆盖新草稿', async () => {
    const send = deferred();
    const app = makeApp(call => call.path === '/chat/send' ? send.promise : normal(call));
    await app.run('await enterChat(); await openChat(friends[0]);');
    const input = app.dom['message-input'];
    input.value = 'first';
    const sending = app.run('await Promise.all([sendMessage(), sendMessage()]);');
    input.value = 'second';
    await app.run('await openGroupChat(groups[0]);');
    assert.equal(input.value, '');
    input.value = 'group';
    send.resolve(ok({ id: '1', room_id: 101, from_user_id: 1, content: 'first', type: 1 }));
    await sending;
    assert.equal(app.calls.filter(c => c.path === '/chat/send').length, 1);
    assert.equal(input.value, 'group');
    await app.run('await openChat(friends[0]);');
    assert.equal(input.value, 'second');
});

test('通过页面按钮退出、重新登录后，个人资料加载失败不显示或提交前账号资料', async () => {
    const app = makeApp(call => {
        if (call.path === '/users/info') {
            return call.token === 'Bearer UA' ? ok({ ID: 1, name: 'Account A', sex: 1 }) : { code: 500 };
        }
        if (call.path === '/login') return ok({ token: 'UB', user: { ID: 2, name: 'B' } });
        return normal(call);
    });
    await app.run('await enterChat();');
    const click = id => app.dom[id].events.click();
    await click('profile-btn');
    assert.equal(app.dom['edit-name'].value, 'Account A');
    await click('logout-btn');
    app.dom['phone-input'].value = '13800000000';
    app.dom['password-input'].value = 'mock password';
    await click('auth-btn');
    assert.equal(await app.run('return myUID();'), 2);
    await click('profile-btn');
    assert.equal(app.dom['edit-name'].value, '');
    assert.equal(app.dom['save-profile-btn'].disabled, true);
    await click('save-profile-btn');
    assert.ok(!app.calls.some(c => c.method === 'PUT'));
});

test('当前账号的 401 仍会正常登出，初始化中的旧请求不会重启 WebSocket', async () => {
    const app = makeApp(call => call.path === '/friend/list'
        ? { code: 40101, status: 401, msg: '请重新登录' } : normal(call));
    await app.run('await enterChat();');
    assert.equal(await app.run('return token;'), '');
    assert.equal(await app.run('return ws;'), null);
    assert.equal(app.dom['chat-page'].classList.contains('hidden'), true);
    assert.deepEqual(app.alerts, ['请重新登录']);
});
