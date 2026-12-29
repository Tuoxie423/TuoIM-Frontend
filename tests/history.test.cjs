const test = require('node:test');
const assert = require('node:assert/strict');
const { makeApp, ok, deferred } = require('./harness.cjs');

const friend = { uid: 7, name: 'C' };
const msg = (id, room = 101) => ({
    id: String(id), room_id: room, from_user_id: 7, type: 1, content: 'm' + id,
});
const page = top => ok({
    list: Array.from({ length: 20 }, (_, i) => msg(top - i)),
    has_more: top > 20,
});

function normal({ path }) {
    if (path === '/group/list') return ok([]);
    if (path === '/friend/list') return ok([friend]);
    if (path === '/friend/unreadNum') return ok(0);
    if (path === '/room/get_or_create') return ok({ room_id: 101 });
    if (path.startsWith('/chat/history')) return ok({ list: [], has_more: false });
    return { code: 400 };
}

test('重连后按最新页尾继续分页，从缓存 1–20 和最新 41–60 补齐中间缺口', async () => {
    let top = 20;
    const cursors = [];
    const app = makeApp(call => {
        if (!call.path.startsWith('/chat/history')) return normal(call);
        const cursor = new URL(call.path, 'http://local').searchParams.get('cursor');
        cursors.push(cursor);
        return page(cursor ? Number(cursor) - 1 : top);
    });
    await app.run('await enterChat(); await openChat(friends[0]);');
    top = 60;
    await app.run('ws.onclose(); connectWS(); ws.onopen();');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(await app.run("return historyState['friend:7'].cursor;"), '41');
    assert.equal(app.dom['message-list'].children.length, 21); // 20 条 + 分页按钮
    await app.run('await loadMoreHistory(); await loadMoreHistory();');
    assert.deepEqual(cursors, [null, null, '41', '21']);
    const ids = await app.run("return messages['friend:7'].map(m => m.id);");
    assert.deepEqual(Array.from(ids), Array.from({ length: 60 }, (_, i) => String(i + 1)));
    assert.equal(app.dom['message-list'].children.length, 60);
    await app.run('await openChat(friends[0]);');
    assert.equal(app.dom['message-list'].children.length, 60);
});

test('迟到的旧分页不能覆盖新一轮历史游标，翻页失败后可重试', async () => {
    const late = deferred();
    let n = 0;
    const app = makeApp(call => {
        if (!call.path.startsWith('/chat/history')) return normal(call);
        return [page(40), late.promise, page(80), { code: 500 }, page(60)][n++];
    });
    await app.run('await enterChat(); await openChat(friends[0]);');
    const more = app.run('await loadMoreHistory();');
    await app.run('await openChat(friends[0]);');
    late.resolve(page(20));
    await more;
    await app.run('await loadMoreHistory();');
    assert.equal(await app.run("return historyState['friend:7'].cursor;"), '61');
    await app.run('await loadMoreHistory();');
    assert.match(app.calls.at(-1).path, /cursor=61&/);
    assert.equal(await app.run("return historyState['friend:7'].cursor;"), '41');
});

test('已退群的离线消息及群列表失败时的未知推送都不能混入好友私聊', async () => {
    for (const fail of [false, true]) {
        const app = makeApp(call =>
            fail && call.path === '/group/list' ? { code: 500 } : normal(call));
        await app.run('await enterChat(); await onReceive(' + JSON.stringify(msg(1, 805)) + ');');
        assert.equal(await app.run('return roomMap[805];'), undefined);
        assert.equal(await app.run("return unreadChats['friend:7'];"), undefined);
        await app.run('await openChat(friends[0]);');
        assert.equal(app.dom['message-list'].children.length, 0);
    }
});

test('从未打开的单聊先核对房间，同一批消息共用一次查询并按雪花 ID 去重排序', async () => {
    const app = makeApp(normal);
    const first = '9007199254740992', last = '9007199254740993';
    const batch = [msg(last), msg(first), msg(last)];
    await app.run('await enterChat(); await Promise.all(' + JSON.stringify(batch) + '.map(onReceive));');
    assert.equal(app.calls.filter(c => c.path === '/room/get_or_create').length, 1);
    assert.equal(await app.run("return unreadChats['friend:7'];"), 2);
    const ids = await app.run("return messages['friend:7'].map(m => m.id);");
    assert.deepEqual(Array.from(ids), [first, last]);
    await app.run('await openChat(friends[0]);');
    assert.equal(app.dom['message-list'].children.length, 2);
});

test('新群推送经群列表确认后归入群聊，不发起私聊请求', async () => {
    let joined = false;
    const app = makeApp(call => joined && call.path === '/group/list'
        ? ok([{ room_id: 805, name: 'New' }]) : normal(call));
    await app.run('await enterChat();');
    joined = true;
    await app.run('await onReceive(' + JSON.stringify(msg(1, 805)) + ');');
    assert.equal(await app.run("return unreadChats['group:805'];"), 1);
    assert.ok(!app.calls.some(c => c.path === '/room/get_or_create'));
});

test('旧账号仍在核验的私聊推送不写入新账号', async () => {
    const entered = deferred(), pending = deferred();
    const app = makeApp(call => {
        if (call.path === '/room/get_or_create') {
            entered.resolve();
            return pending.promise;
        }
        return normal(call);
    });
    const receive = app.run('await enterChat(); await onReceive(' + JSON.stringify(msg(1)) + ');');
    await entered.promise;
    await app.run("logout(); token='UB'; currentUser={ID:2}; await enterChat();");
    pending.resolve(ok({ room_id: 101 }));
    await receive;
    assert.equal(await app.run('return roomMap[101];'), undefined);
    assert.equal(await app.run('return Object.keys(messages).length;'), 0);
});

test('已失去访问权的群消息不会触发创建单聊房间', async () => {
    const app = makeApp(call => call.path.startsWith('/chat/history?room_id=805')
        ? { code: 400, msg: '无权访问该会话' } : normal(call));
    await app.run('await enterChat(); await onReceive(' + JSON.stringify(msg(1, 805)) + ');');
    assert.ok(!app.calls.some(c => c.path === '/room/get_or_create'));
    assert.equal(await app.run('return roomMap[805];'), undefined);
});

test('首次核验失败时只重试一次，恢复后同一房间的消息均正常归档', async () => {
    let checks = 0;
    const app = makeApp(call => {
        if (call.path === '/room/get_or_create' && ++checks === 1) return { code: 500 };
        return normal(call);
    });
    const batch = JSON.stringify([msg(1), msg(2)]);
    await app.run('await enterChat(); await Promise.all(' + batch + '.map(onReceive));');
    assert.equal(checks, 2);
    assert.equal(await app.run("return unreadChats['friend:7'];"), 2);
});

test('接收消息时，同一房间重新映射不会吞掉推送', async () => {
    const app = makeApp(normal);
    await app.run(`
        roomMap[805] = { type: 'group', id: 805, name: 'Old' };
        const received = onReceive({ id: '33', room_id: 805, from_user_id: 7, type: 1, content: 'hi' });
        roomMap[805] = { type: 'group', id: 805, name: 'New' };
        await received;
    `);
    assert.equal(await app.run("return unreadChats['group:805'];"), 1);
});
