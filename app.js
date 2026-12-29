// ===== 配置（兼容本地 serve.js 调试与生产 Nginx 同源反代） =====
const IS_LOCAL_DEV = location.protocol === 'file:' || location.port === '8000';
const HOST = location.protocol === 'file:' ? 'localhost' : location.hostname;
const API_ORIGIN = IS_LOCAL_DEV ? `http://${HOST}:8080` : location.origin;
const API = `${API_ORIGIN}/api`;
const WS = IS_LOCAL_DEV
    ? `ws://${HOST}:8081/ws`
    : `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;

const HISTORY_PAGE_SIZE = 20;
const MAX_UPLOAD_SIZE = 5 * 1024 * 1024; // 5MB（与后端一致）
const ALLOWED_IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];

// ===== 全局状态 =====
let token = localStorage.getItem('token') || '';
let currentUser = null;   // 当前登录用户资料
let session = new AbortController(); // 换号时取消请求，旧会话的异步任务不得回写
let ws = null;
let heartbeatTimer = null;
let reconnectTimer = null;
let pollTimer = null;
let reconnectAttempts = 0;
let manualClose = false;

let currentChat = null;   // 当前聊天对象 { type: 'friend'|'group', id, name, roomID? }
let friends = [];         // 好友列表
let groups = [];          // 群列表
let messages = {};        // 消息缓存，key: `${type}:${id}` -> Message[]
let historyState = {};    // 历史分页状态，key -> { roomID, cursor, hasMore, loading }
let unreadChats = {};     // 会话未读计数，key -> number
let roomMap = {};         // room_id -> { type, id, name }（用于收消息时关联）
let userMap = {};         // uid -> name（用于群聊显示发送者昵称）
let drafts = {};
const roomLookups = new Map(); // 同一房间的离线消息共用一次核验

let groupSettings = null; // 绑定打开弹窗时的聊天对象和成员
let refreshingGroupsPromise = null;
let refreshingFriendsPromise = null;
let authExpiredHandling = false;

// ===== DOM & 工具函数 =====
const $ = (id) => document.getElementById(id);

function escapeHTML(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function chatKey(chat) {
    return `${chat.type}:${chat.id}`;
}

function fullURL(path) {
    if (!path) return '';
    if (path.startsWith('http://') || path.startsWith('https://')) return path;
    return `${API_ORIGIN}${path.startsWith('/') ? '' : '/'}${path}`;
}

function avatarHTML(avatar, name) {
    const safeName = escapeHTML(name || '?');
    if (avatar) {
        return `<img src="${escapeHTML(fullURL(avatar))}" alt="${safeName}" class="avatar">`;
    }
    const initial = escapeHTML((name || '?').charAt(0).toUpperCase());
    return `<span class="avatar avatar-default">${initial}</span>`;
}

// 比较两个雪花 ID（字符串形式，避免 JS Number 精度丢失）
function compareMessageID(a, b) {
    const idA = String(a?.id || '');
    const idB = String(b?.id || '');
    if (idA && idB) {
        if (idA.length !== idB.length) return idA.length - idB.length;
        if (idA < idB) return -1;
        if (idA > idB) return 1;
        return 0;
    }
    const tA = a?.CreatedAt ? new Date(a.CreatedAt).getTime() : 0;
    const tB = b?.CreatedAt ? new Date(b.CreatedAt).getTime() : 0;
    return tA - tB;
}

// 安全解析当前用户 UID（优先读已加载的用户信息，回退 Base64URL 解码 JWT）
function myUID() {
    if (currentUser && currentUser.ID) return Number(currentUser.ID);
    try {
        const part = token.split('.')[1];
        if (!part) return 0;
        const base64 = part.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const payload = JSON.parse(atob(padded));
        return Number(payload.user_id) || 0;
    } catch (err) {
        return 0;
    }
}

function setWSStatus(state) {
    const el = $('ws-status');
    if (!el) return;
    el.className = `ws-status ${state}`;
    if (state === 'online') {
        el.textContent = '已连接';
        el.title = '实时通信正常';
    } else if (state === 'connecting') {
        el.textContent = '连接中';
        el.title = '正在连接实时服务...';
    } else {
        el.textContent = '已断开';
        el.title = '实时连接已断开';
    }
}

// 退出或重新登录后返回 null，调用方直接结束，不弹错、不继续下一步请求。
async function api(path, method = 'GET', body = null, options = {}) {
    const { signal } = session;
    const isUpload = body instanceof FormData;
    const headers = {};
    if (body !== null && !isUpload) headers['Content-Type'] = 'application/json';
    if (token) headers['Authorization'] = `Bearer ${token}`;

    try {
        const res = await fetch(`${API}${path}`, {
            method,
            headers,
            signal,
            body: body === null || isUpload ? body : JSON.stringify(body),
        });

        let data;
        try {
            data = await res.json();
        } catch (err) {
            data = { code: res.status || -1, msg: `服务响应异常（HTTP ${res.status}）` };
        }

        if (signal.aborted) return null;
        const isAuthError = res.status === 401 || (data.code >= 40100 && data.code <= 40199);
        if (isAuthError && !options.skipAuthRedirect && token) {
            handleAuthExpired(data.msg || '登录已过期，请重新登录');
            return null;
        }
        return data;
    } catch (err) {
        if (signal.aborted) return null;
        return { code: -1, msg: '网络异常，请检查后端服务是否启动' };
    }
}

function handleAuthExpired(msg) {
    if (authExpiredHandling) return;
    authExpiredHandling = true;
    alert(msg);
    logout();
    authExpiredHandling = false;
}

// ===== 登录 / 注册 =====
let isRegister = false;

$('toggle-auth').addEventListener('click', (e) => {
    e.preventDefault();
    if ($('auth-btn').disabled) return;
    isRegister = !isRegister;
    $('auth-title').textContent = isRegister ? '注册' : '登录';
    $('auth-btn').textContent = isRegister ? '注册' : '登录';
    $('toggle-auth').textContent = isRegister ? '已有账号？去登录' : '没有账号？去注册';
    $('name-input').classList.toggle('hidden', !isRegister);
});

async function submitAuth() {
    if ($('auth-btn').disabled) return;
    const phone = $('phone-input').value.trim();
    const password = $('password-input').value;
    if (!phone || !password) return alert('手机号和密码不能为空');

    const path = isRegister ? '/register' : '/login';
    const body = isRegister
        ? { name: $('name-input').value.trim() || '用户', password, phone }
        : { phone, password };

    $('auth-btn').disabled = true;
    const data = await api(path, 'POST', body, { skipAuthRedirect: true });
    if (!data) return;
    $('auth-btn').disabled = false;
    if (data.code === 0) {
        if (isRegister) {
            alert('注册成功，请登录');
            isRegister = false;
            $('auth-title').textContent = '登录';
            $('auth-btn').textContent = '登录';
            $('toggle-auth').textContent = '没有账号？去注册';
            $('name-input').classList.add('hidden');
            $('password-input').value = '';
        } else {
            token = data.data.token;
            currentUser = data.data.user || null;
            localStorage.setItem('token', token);
            await enterChat();
        }
    } else {
        alert(data.msg || '操作失败');
    }
}

$('auth-btn').addEventListener('click', submitAuth);
['name-input', 'phone-input', 'password-input'].forEach((id) => {
    $(id).addEventListener('keydown', (e) => {
        if (e.key === 'Enter') submitAuth();
    });
});

// ===== 聊天区状态重置 =====
function resetChatArea() {
    currentChat = null;
    closeGroupSettings();
    $('chat-header-name').textContent = '选择一个好友或群聊开始聊天';
    $('delete-friend-btn').classList.add('hidden');
    $('group-members-btn').classList.add('hidden');
    $('chat-page').classList.remove('show-chat');
    $('message-list').innerHTML = '';
    $('emoji-panel').classList.add('hidden');
    $('message-input').value = '';
    $('message-input').disabled = true;
    $('send-btn').disabled = true;
    $('emoji-btn').disabled = true;
    $('image-btn').disabled = true;
    renderFriends();
    renderGroups();
}

function selectChat(chat) {
    if (currentChat) drafts[chatKey(currentChat)] = $('message-input').value;
    closeGroupSettings();
    currentChat = chat;
    const key = chatKey(chat);
    unreadChats[key] = 0;
    $('message-input').value = drafts[key] || '';
    $('emoji-panel').classList.add('hidden');
    $('chat-page').classList.add('show-chat');
    $('message-input').disabled = false;
    $('send-btn').disabled = false;
    $('emoji-btn').disabled = false;
    $('image-btn').disabled = false;
    renderFriends();
    renderGroups();
    renderMessages({ scrollToBottom: true });
}

function resetSession() {
    session.abort();
    session = new AbortController();
    stopTimers();
    closeSocket();
    setWSStatus('offline');
    refreshingFriendsPromise = null;
    refreshingGroupsPromise = null;
    roomLookups.clear();
    friends = [];
    groups = [];
    messages = {};
    historyState = {};
    unreadChats = {};
    roomMap = {};
    userMap = {};
    drafts = {};
    $('profile-modal').classList.add('hidden');
    $('create-group-modal').classList.add('hidden');
    $('profile-info').innerHTML = '';
    $('edit-name').value = '';
    $('edit-sex').value = '3';
    $('group-name-input').value = '';
    $('create-group-friend-list').innerHTML = '';
    $('search-input').value = '';
    $('search-result').innerHTML = '';
    $('apply-list').innerHTML = '';
    $('apply-list').classList.add('hidden');
    $('apply-arrow').textContent = '▸';
    updateUnreadBadge(0);
    resetChatArea();
}

// ===== 进入聊天页 =====
async function enterChat() {
    resetSession();
    const { signal } = session;
    $('auth-page').classList.add('hidden');
    $('chat-page').classList.remove('hidden');

    if (currentUser && currentUser.ID) {
        userMap[Number(currentUser.ID)] = currentUser.name || `用户${currentUser.ID}`;
    }

    // 先加载好友列表、群列表和未读好友申请数（不调 applyList，以免把未读申请直接标记为已读）
    await Promise.all([loadFriends(), loadGroups(), loadUnreadApplyNum()]);
    if (signal.aborted) return;

    // 基础列表就绪后再连 WebSocket，确保离线补推的群聊/单聊消息能正确归档
    manualClose = false;
    reconnectAttempts = 0;
    connectWS();

    // 低频轮询：刷新好友在线状态与未读好友申请数（unreadNum 为只读接口，不会误标已读）
    pollTimer = setInterval(() => {
        if (signal.aborted || !token) return;
        loadUnreadApplyNum();
        loadFriends();
    }, 20000);
}

function stopTimers() {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    clearInterval(pollTimer);
    pollTimer = null;
}

// ===== WebSocket（含心跳与断线自动重连） =====
function closeSocket() {
    if (!ws) return;
    const oldWs = ws;
    ws = null;
    oldWs.onopen = oldWs.onmessage = oldWs.onerror = oldWs.onclose = null;
    try { oldWs.close(); } catch (err) {}
}

function connectWS() {
    if (!token || manualClose) return;

    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;

    closeSocket();
    setWSStatus('connecting');
    const socket = new WebSocket(`${WS}?token=${encodeURIComponent(token)}`);
    ws = socket;

    socket.onopen = () => {
        if (ws !== socket) return;
        console.log('✅ WebSocket 已连接');
        const wasReconnect = reconnectAttempts > 0;
        reconnectAttempts = 0;
        setWSStatus('online');

        heartbeatTimer = setInterval(() => {
            if (socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ type: 'heartbeat' }));
            }
        }, 30000);

        if (wasReconnect) {
            loadFriends();
            loadGroups();
            loadUnreadApplyNum();
            if (currentChat?.roomID) loadInitialHistory(chatKey(currentChat), currentChat.roomID);
        }
    };

    socket.onmessage = (e) => {
        if (ws !== socket) return;
        try {
            onReceive(JSON.parse(e.data));
        } catch (err) {
            console.warn('WS 消息解析失败:', err);
        }
    };

    socket.onerror = (e) => {
        if (ws !== socket) return;
        console.log('❌ WebSocket 错误:', e);
    };

    socket.onclose = () => {
        if (ws !== socket) return;
        console.log('🔌 WebSocket 已关闭');
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
        setWSStatus('offline');

        if (!manualClose && token) {
            scheduleReconnect();
        }
    };
}

function scheduleReconnect() {
    clearTimeout(reconnectTimer);
    const delay = Math.min(2000 * Math.pow(2, reconnectAttempts), 30000);
    reconnectAttempts++;
    setWSStatus('connecting');
    reconnectTimer = setTimeout(() => {
        if (!manualClose && token) {
            connectWS();
        }
    }, delay);
}

// 推送没有房间类型。退群前的离线消息也可能补推，不能仅凭发送人推断是私聊。
// null 表示确定不归档，undefined 表示查询暂时失败，可重试。
async function lookupRoom(msg) {
    const { signal } = session;
    const refreshed = await loadGroups();
    if (signal.aborted) return null;
    if (roomMap[msg.room_id]) return roomMap[msg.room_id];
    if (!refreshed) return undefined;

    const fromUID = Number(msg.from_user_id);
    if (!fromUID || fromUID === myUID()) return null;

    if (!friends.some((f) => Number(f.uid) === fromUID)) {
        const loaded = await loadFriends();
        if (signal.aborted) return null;
        if (!loaded) return undefined;
    }
    const friend = friends.find((f) => Number(f.uid) === fromUID);
    if (!friend) return null;

    // 先用只读接口确认仍可访问，防止已退群的消息触发创建空的单聊房间。
    const access = await api(`/chat/history?room_id=${encodeURIComponent(msg.room_id)}&limit=1`);
    if (signal.aborted || !access || access.code === 400) return null;
    if (access.code !== 0) return undefined;
    if (roomMap[msg.room_id]) return roomMap[msg.room_id];
    const room = await api('/room/get_or_create', 'POST', { to_user_id: fromUID });
    if (signal.aborted || !room || room.code === 400) return null;
    if (room.code !== 0) return undefined;
    if (room.data.room_id !== msg.room_id) return null;
    const info = { type: 'friend', id: fromUID, name: friend.name || `用户${fromUID}` };
    roomMap[msg.room_id] = info;
    return info;
}

async function lookupWithRetry(msg) {
    const { signal } = session;
    const info = await lookupRoom(msg);
    if (info !== undefined || signal.aborted) return info;
    await new Promise(resolve => setTimeout(resolve, 2000));
    if (signal.aborted) return null;
    return roomMap[msg.room_id] || lookupRoom(msg);
}

function resolveRoomInfo(msg) {
    const id = msg.room_id;
    if (roomMap[id]) return roomMap[id];
    if (!roomLookups.has(id)) {
        const lookup = lookupWithRetry(msg).finally(() => {
            if (roomLookups.get(id) === lookup) roomLookups.delete(id);
        });
        roomLookups.set(id, lookup);
    }
    return roomLookups.get(id);
}

// 追加单条消息并按雪花 id 去重、按时间/id 有序合并
function appendMessage(key, msg) {
    if (!messages[key]) messages[key] = [];
    const list = messages[key];
    const msgID = msg && msg.id ? String(msg.id) : '';
    if (msgID && list.some((item) => String(item.id || '') === msgID)) {
        return false;
    }
    list.push(msg);
    list.sort(compareMessageID);
    return true;
}

// 批量合并历史消息并按雪花 id 去重
function mergeMessages(key, incoming) {
    if (!messages[key]) messages[key] = [];
    const existing = messages[key];
    const seen = new Set(existing.map((m) => String(m.id || '')).filter(Boolean));
    incoming.forEach((m) => {
        const id = m && m.id ? String(m.id) : '';
        if (id && seen.has(id)) return;
        if (id) seen.add(id);
        existing.push(m);
    });
    existing.sort(compareMessageID);
}

// 收到新消息（实时推送或上线补推离线消息）
async function onReceive(msg) {
    if (!msg || !msg.room_id) return;
    const { signal } = session;
    const info = await resolveRoomInfo(msg);
    const mapped = roomMap[msg.room_id];
    if (signal.aborted || !info || !mapped || chatKey(mapped) !== chatKey(info)) return;
    if (info.type === 'friend' && Number(msg.from_user_id) !== Number(info.id)) return;

    const key = chatKey(info);
    const added = appendMessage(key, msg);
    if (!added) return;

    if (currentChat && chatKey(currentChat) === key) {
        renderMessages({ scrollToBottom: true });
    } else {
        unreadChats[key] = (unreadChats[key] || 0) + 1;
        if (info.type === 'friend') {
            renderFriends();
        } else {
            renderGroups();
        }
    }
}

// ===== 好友 =====
async function loadFriends() {
    if (refreshingFriendsPromise) return refreshingFriendsPromise;
    const { signal } = session;
    refreshingFriendsPromise = (async () => {
        const data = await api('/friend/list');
        if (signal.aborted || data?.code !== 0) return;
        friends = data.data || [];
        friends.forEach((f) => {
            userMap[f.uid] = f.name || `用户${f.uid}`;
        });
        renderFriends();
        return true;
    })();
    try {
        return await refreshingFriendsPromise;
    } finally {
        if (!signal.aborted) refreshingFriendsPromise = null;
    }
}

function renderFriends() {
    const list = $('friend-list');
    list.innerHTML = '';
    if (friends.length === 0) {
        list.innerHTML = '<div class="empty-tip">暂无好友</div>';
        return;
    }
    friends.forEach((f) => {
        const key = `friend:${f.uid}`;
        const unread = unreadChats[key] || 0;
        const isActive = currentChat && currentChat.type === 'friend' && Number(currentChat.id) === Number(f.uid);

        const div = document.createElement('div');
        div.className = `friend-item${isActive ? ' active' : ''}`;
        const name = f.name || `用户${f.uid}`;
        const status = f.online ? '在线' : '离线';
        div.innerHTML = `
            ${avatarHTML(f.avatar, name)}
            <div class="friend-main">
                <span class="name">${escapeHTML(name)}</span>
                <span class="status-text ${f.online ? 'online' : 'offline'}">${status}</span>
            </div>
            ${unread > 0 ? `<span class="chat-unread">${unread > 99 ? '99+' : unread}</span>` : ''}
        `;
        div.onclick = () => openChat(f);
        list.appendChild(div);
    });
}

// 删除好友
$('delete-friend-btn').addEventListener('click', deleteCurrentFriend);

async function deleteCurrentFriend() {
    if (!currentChat || currentChat.type !== 'friend') return;
    const chat = currentChat;
    const targetName = chat.name;
    const targetUID = chat.id;
    if (!confirm(`确定要删除好友「${targetName}」吗？`)) return;

    const data = await api('/friend/delete', 'DELETE', { friend_uid: targetUID });
    if (!data) return;
    if (data.code === 0) {
        alert('已删除好友');
        const key = chatKey(chat);
        delete unreadChats[key];
        delete drafts[key];
        if (currentChat && chatKey(currentChat) === key) resetChatArea();
        await loadFriends();
    } else {
        alert(data.msg || '删除好友失败');
    }
}

// ===== 群聊 =====
async function loadGroups() {
    if (refreshingGroupsPromise) return refreshingGroupsPromise;
    const { signal } = session;
    refreshingGroupsPromise = (async () => {
        const data = await api('/group/list');
        if (signal.aborted || data?.code !== 0) return;
        groups = data.data || [];
        for (const id in roomMap) {
            if (roomMap[id].type === 'group') delete roomMap[id];
        }
        groups.forEach((g) => {
            roomMap[g.room_id] = { type: 'group', id: g.room_id, name: g.name };
        });
        renderGroups();
        return true;
    })();
    try {
        return await refreshingGroupsPromise;
    } finally {
        if (!signal.aborted) refreshingGroupsPromise = null;
    }
}

function renderGroups() {
    const list = $('group-list');
    list.innerHTML = '';
    if (groups.length === 0) {
        list.innerHTML = '<div class="empty-tip">暂无群聊</div>';
        return;
    }
    groups.forEach((g) => {
        const key = `group:${g.room_id}`;
        const unread = unreadChats[key] || 0;
        const isActive = currentChat && currentChat.type === 'group' && Number(currentChat.id) === Number(g.room_id);

        const div = document.createElement('div');
        div.className = `friend-item${isActive ? ' active' : ''}`;
        div.innerHTML = `
            ${avatarHTML(g.avatar, g.name)}
            <div class="friend-main"><span class="name">${escapeHTML(g.name)}</span></div>
            ${unread > 0 ? `<span class="chat-unread">${unread > 99 ? '99+' : unread}</span>` : ''}
        `;
        div.onclick = () => openGroupChat(g);
        list.appendChild(div);
    });
}

async function openGroupChat(group) {
    const chat = { type: 'group', id: group.room_id, name: group.name, roomID: group.room_id };
    selectChat(chat);
    $('chat-header-name').textContent = `${group.name}（群聊）`;
    $('delete-friend-btn').classList.add('hidden');
    $('group-members-btn').classList.remove('hidden');

    // 加载群成员（填充昵称映射）
    const membersData = await api(`/group/members?room_id=${encodeURIComponent(group.room_id)}`);
    if (!membersData || currentChat !== chat) return;
    if (membersData.code === 0) {
        (membersData.data || []).forEach((m) => {
            userMap[m.uid] = m.name || `用户${m.uid}`;
        });
    }

    await loadInitialHistory(chatKey(chat), group.room_id);
}

// ===== 搜索 + 申请好友 =====
$('search-btn').addEventListener('click', searchUser);
$('search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') searchUser();
});

async function searchUser() {
    const phone = $('search-input').value.trim();
    if (!phone) return alert('请输入手机号');
    const data = await api(`/users/search?phone=${encodeURIComponent(phone)}`);
    if (!data) return;
    const box = $('search-result');
    box.innerHTML = '';
    if (data.code !== 0) {
        box.innerHTML = `<div class="search-item">${escapeHTML(data.msg || '未找到')}</div>`;
        return;
    }

    const u = data.data;
    const wrap = document.createElement('div');
    wrap.className = 'search-card';

    const top = document.createElement('div');
    top.className = 'search-item-head';
    top.innerHTML = `
        ${avatarHTML(u.avatar, u.name)}
        <div class="friend-main">
            <span class="name">${escapeHTML(u.name || `用户${u.ID}`)}</span>
            <span class="search-phone">${escapeHTML(phone)}</span>
        </div>
    `;

    const actionRow = document.createElement('div');
    actionRow.className = 'search-apply-row';
    const msgInput = document.createElement('input');
    msgInput.className = 'apply-msg-input';
    msgInput.placeholder = '验证消息（选填）';
    const btn = document.createElement('button');
    btn.className = 'item-btn';
    btn.textContent = '加好友';
    btn.onclick = () => applyFriend(u.ID, msgInput.value.trim());

    actionRow.appendChild(msgInput);
    actionRow.appendChild(btn);
    wrap.appendChild(top);
    wrap.appendChild(actionRow);
    box.appendChild(wrap);
}

async function applyFriend(uid, msg) {
    const data = await api('/friend/apply', 'POST', {
        to_user_id: uid,
        msg: msg || '请求添加你为好友',
    });
    if (!data) return;
    alert(data.msg || '操作失败');
    if (data.code === 0) {
        $('search-result').innerHTML = '';
        $('search-input').value = '';
    }
}

// ===== 好友申请阅读状态与列表 =====
function updateUnreadBadge(num) {
    const badge = $('unread-badge');
    const count = Number(num) || 0;
    if (count > 0) {
        badge.textContent = count > 99 ? '99+' : String(count);
        badge.classList.remove('hidden');
    } else {
        badge.textContent = '';
        badge.classList.add('hidden');
    }
}

// 仅查询未读申请数（不触发后端标记已读）
async function loadUnreadApplyNum() {
    const data = await api('/friend/unreadNum');
    if (data?.code === 0) {
        updateUnreadBadge(data.data);
    }
}

// 点击「申请列表」展开时再拉取列表，由后端统一将未读标为已读
$('apply-list-title').addEventListener('click', () => {
    const box = $('apply-list');
    const willOpen = box.classList.contains('hidden');
    box.classList.toggle('hidden');
    $('apply-arrow').textContent = willOpen ? '▾' : '▸';
    if (willOpen) {
        loadApplyList();
    }
});

async function loadApplyList() {
    const data = await api('/friend/applyList');
    if (data?.code !== 0) return;

    // 后端 GetApplyList 已将当前所有未读申请标为已读，同步清零未读角标
    updateUnreadBadge(0);

    const list = data.data || [];
    const box = $('apply-list');
    box.innerHTML = '';
    if (list.length === 0) {
        box.innerHTML = '<div class="empty-tip">暂无好友申请</div>';
        return;
    }

    list.forEach((a) => {
        const div = document.createElement('div');
        div.className = 'apply-item';

        const infoWrap = document.createElement('div');
        infoWrap.className = 'apply-info';
        const displayName = a.name || `用户${a.uid}`;
        infoWrap.innerHTML = `
            ${avatarHTML(a.avatar, displayName)}
            <div class="friend-main">
                <span class="name">${escapeHTML(displayName)}</span>
                <span class="apply-msg">${escapeHTML(a.msg || '申请添加你为好友')}</span>
            </div>
        `;
        div.appendChild(infoWrap);

        const actions = document.createElement('div');
        actions.className = 'apply-actions';
        if (a.status === 1) {
            const agree = document.createElement('button');
            agree.className = 'item-btn';
            agree.textContent = '同意';
            agree.onclick = () => handleApply(a.uid, true);

            const reject = document.createElement('button');
            reject.className = 'item-btn gray';
            reject.textContent = '拒绝';
            reject.onclick = () => handleApply(a.uid, false);

            actions.appendChild(agree);
            actions.appendChild(reject);
        } else {
            const statusText = document.createElement('span');
            statusText.className = 'apply-status-text';
            statusText.textContent = a.status === 2 ? '已同意' : '已拒绝';
            actions.appendChild(statusText);
        }
        div.appendChild(actions);
        box.appendChild(div);
    });
}

async function handleApply(applyUID, agree) {
    const { signal } = session;
    const path = agree ? '/friend/agree' : '/friend/reject';
    const data = await api(path, 'POST', { apply_uid: applyUID });
    if (!data) return;
    if (data.code === 0) {
        await loadApplyList();
        if (!signal.aborted) await loadFriends();
    } else {
        alert(data.msg || '操作失败');
    }
}

// ===== 单聊 & 历史消息游标分页 =====
async function openChat(friend) {
    const chat = {
        type: 'friend',
        id: friend.uid,
        name: friend.name || `用户${friend.uid}`,
        roomID: 0,
    };
    selectChat(chat);

    $('chat-header-name').textContent = `与 ${chat.name} 聊天`;
    $('delete-friend-btn').classList.remove('hidden');
    $('group-members-btn').classList.add('hidden');

    // ① 获取/创建房间，拿到 room_id
    const roomData = await api('/room/get_or_create', 'POST', { to_user_id: friend.uid });
    if (!roomData || currentChat !== chat) return;

    if (roomData.code === 0) {
        const roomID = roomData.data.room_id;
        chat.roomID = roomID;
        roomMap[roomID] = { type: 'friend', id: friend.uid, name: chat.name };
        await loadInitialHistory(chatKey(chat), roomID);
    } else {
        alert(roomData.msg || '打开会话失败');
        renderMessages({ scrollToBottom: true });
    }
}

// 后端按 ID 倒序返回。游标跟随已拉取的连续页，不能取混有旧缓存或推送的全局最小值。
function mergeHistoryPage(key, state, data, initial) {
    const page = (data.list || []).filter((m) => m.room_id === state.roomID);
    mergeMessages(key, page);
    const overlaps = initial && state.newest && page.some((m) => m.id === state.newest);
    if (initial) state.newest = page[0]?.id;
    if (overlaps && data.has_more) return; // 刷新页与上次首页相交，已加载的更早页仍连续
    state.cursor = String(page[page.length - 1]?.id || '');
    state.hasMore = Boolean(data.has_more && state.cursor);
}

async function loadInitialHistory(key, roomID) {
    const previous = historyState[key];
    const state = previous?.roomID === roomID
        ? { ...previous, loading: true }
        : { roomID, cursor: '', hasMore: false, loading: true };
    historyState[key] = state;
    const history = await api(`/chat/history?room_id=${encodeURIComponent(roomID)}&limit=${HISTORY_PAGE_SIZE}`);
    if (!history || historyState[key] !== state) return;
    state.loading = false;

    if (history.code === 0) {
        mergeHistoryPage(key, state, history.data, true);
    } else if (currentChat && chatKey(currentChat) === key) {
        alert(history.msg || '加载历史消息失败');
    }

    if (currentChat && chatKey(currentChat) === key) {
        renderMessages({ scrollToBottom: true });
    }
}

async function loadMoreHistory() {
    if (!currentChat) return;
    const key = chatKey(currentChat);
    const state = historyState[key];
    if (!state || !state.hasMore || state.loading || !state.cursor) return;

    state.loading = true;
    renderMessages({ preserveScroll: true });

    const listEl = $('message-list');
    const prevScrollHeight = listEl.scrollHeight;
    const prevScrollTop = listEl.scrollTop;

    const history = await api(
        `/chat/history?room_id=${encodeURIComponent(state.roomID)}&cursor=${encodeURIComponent(state.cursor)}&limit=${HISTORY_PAGE_SIZE}`
    );
    if (!history || historyState[key] !== state) return;
    state.loading = false;

    if (history.code === 0) {
        mergeHistoryPage(key, state, history.data, false);
    } else if (currentChat && chatKey(currentChat) === key) {
        alert(history.msg || '加载历史消息失败');
    }

    if (currentChat && chatKey(currentChat) === key) {
        renderMessages({ preserveScroll: true });
        const newScrollHeight = listEl.scrollHeight;
        listEl.scrollTop = prevScrollTop + (newScrollHeight - prevScrollHeight);
    }
}

function renderMessages(options = {}) {
    const list = $('message-list');
    list.innerHTML = '';
    if (!currentChat) return;

    const key = chatKey(currentChat);
    const state = historyState[key];

    // 顶部游标分页加载更多按钮
    if (state && state.hasMore) {
        const loadMoreBtn = document.createElement('button');
        loadMoreBtn.className = 'load-more-btn';
        loadMoreBtn.disabled = state.loading;
        loadMoreBtn.textContent = state.loading ? '正在加载...' : '加载更多历史消息';
        loadMoreBtn.onclick = loadMoreHistory;
        list.appendChild(loadMoreBtn);
    }

    const msgs = messages[key] || [];
    const uid = myUID();
    msgs.forEach((m) => {
        if (currentChat.roomID && m.room_id !== currentChat.roomID) return;
        // 缺口补齐之前，避免把旧缓存直接拼在最新一页之前。
        if (state?.hasMore && compareMessageID(m, { id: state.cursor }) < 0) return;
        const mine = Number(m.from_user_id) === uid;
        const div = document.createElement('div');
        div.className = 'msg ' + (mine ? 'mine' : 'other');

        if (!mine && currentChat.type === 'group') {
            const senderEl = document.createElement('span');
            senderEl.className = 'msg-sender';
            senderEl.textContent = userMap[m.from_user_id] || `用户${m.from_user_id}`;
            div.appendChild(senderEl);
        }

        if (m.type === 2) {
            const img = document.createElement('img');
            const imgURL = fullURL(m.content);
            img.src = imgURL;
            img.className = 'msg-image';
            img.alt = '图片消息';
            img.onclick = () => window.open(imgURL, '_blank', 'noopener,noreferrer');
            div.appendChild(img);
        } else {
            const contentEl = document.createElement('span');
            contentEl.className = 'msg-text';
            contentEl.textContent = m.content || '';
            div.appendChild(contentEl);
        }

        const time = m.CreatedAt
            ? new Date(m.CreatedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
            : '';
        const timeEl = document.createElement('span');
        timeEl.className = 'msg-time';
        timeEl.textContent = time;
        div.appendChild(timeEl);

        list.appendChild(div);
    });

    if (options.scrollToBottom || !options.preserveScroll) {
        list.scrollTop = list.scrollHeight;
    }
}

// ===== 发送文本消息 =====
$('send-btn').addEventListener('click', sendMessage);
$('message-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendMessage();
});

async function sendMessage() {
    const input = $('message-input');
    const content = input.value.trim();
    if (!content || !currentChat) return;

    const chat = currentChat;
    input.value = '';
    delete drafts[chatKey(chat)];
    await sendChatMessage(chat, content, 1);
}

async function sendChatMessage(chat, content, type) {
    const key = chatKey(chat);
    const data = chat.type === 'friend'
        ? await api('/chat/send', 'POST', { to_user_id: chat.id, content, type })
        : await api('/group/send', 'POST', { room_id: chat.id, content, type });
    if (!data) return;

    const active = currentChat && chatKey(currentChat) === key;
    if (data.code !== 0) {
        if (type === 1) {
            if (active) $('message-input').value ||= content;
            else drafts[key] ||= content;
        }
        return alert(data.msg || '发送失败');
    }
    const sentMsg = data.data;
    if (!sentMsg?.room_id || (chat.roomID && sentMsg.room_id !== chat.roomID)) return;
    roomMap[sentMsg.room_id] = { type: chat.type, id: chat.id, name: chat.name };
    appendMessage(key, sentMsg);
    if (active) renderMessages({ scrollToBottom: true });
}

// ===== 建群（支持勾选初始成员） =====
$('create-group-btn').addEventListener('click', () => {
    $('group-name-input').value = '';
    renderCreateGroupFriends();
    $('create-group-modal').classList.remove('hidden');
});
$('close-group-btn').addEventListener('click', () => {
    $('create-group-modal').classList.add('hidden');
});
$('confirm-create-group-btn').addEventListener('click', createGroup);

function renderCreateGroupFriends() {
    const list = $('create-group-friend-list');
    list.innerHTML = '';
    if (friends.length === 0) {
        list.innerHTML = '<div class="empty-tip">暂无好友可选（可直接创建空群）</div>';
        return;
    }
    friends.forEach((f) => {
        const label = document.createElement('label');
        label.className = 'checkbox-member-item';
        const name = f.name || `用户${f.uid}`;
        label.innerHTML = `
            <input type="checkbox" value="${Number(f.uid)}">
            ${avatarHTML(f.avatar, name)}
            <span class="name">${escapeHTML(name)}</span>
        `;
        list.appendChild(label);
    });
}

async function createGroup() {
    const name = $('group-name-input').value.trim();
    if (!name) return alert('请输入群名称');

    const checked = $('create-group-friend-list').querySelectorAll('input[type="checkbox"]:checked');
    const memberUIDs = Array.from(checked).map((el) => Number(el.value));

    const data = await api('/group/create', 'POST', { name, member_uids: memberUIDs });
    if (!data) return;
    if (data.code === 0) {
        alert('建群成功');
        $('create-group-modal').classList.add('hidden');
        $('group-name-input').value = '';
        await loadGroups();
    } else {
        alert(data.msg || '建群失败');
    }
}

// ===== 个人中心 =====
$('profile-btn').addEventListener('click', openProfile);
$('close-profile-btn').addEventListener('click', closeProfile);
$('logout-btn').addEventListener('click', logout);

async function openProfile() {
    const data = await api('/users/info');
    if (!data) return;
    $('save-profile-btn').disabled = data.code !== 0;
    if (data.code === 0) {
        const u = data.data;
        currentUser = u;
        userMap[Number(u.ID)] = u.name || `用户${u.ID}`;
        const sexText = u.sex === 1 ? '男' : u.sex === 2 ? '女' : '未知';
        $('profile-info').innerHTML = `
            <div class="profile-avatar">${avatarHTML(u.avatar, u.name)}</div>
            <p><strong>昵称：</strong>${escapeHTML(u.name || '-')}</p>
            <p><strong>手机号：</strong>${escapeHTML(u.phone || '-')}</p>
            <p><strong>用户ID：</strong>${escapeHTML(u.ID)}</p>
            <p><strong>性别：</strong>${sexText}</p>
        `;
        $('edit-name').value = u.name || '';
        $('edit-sex').value = String(u.sex === 1 || u.sex === 2 || u.sex === 3 ? u.sex : 3);
    } else {
        $('profile-info').innerHTML = '<p>获取用户信息失败</p>';
        $('edit-name').value = '';
        $('edit-sex').value = '3';
    }
    $('profile-modal').classList.remove('hidden');
}

$('save-profile-btn').addEventListener('click', saveProfile);

async function saveProfile() {
    if ($('save-profile-btn').disabled) return;
    const name = $('edit-name').value.trim();
    const sex = parseInt($('edit-sex').value, 10);
    const body = {};
    if (name) body.name = name;
    if (sex >= 1 && sex <= 3) body.sex = sex;
    if (Object.keys(body).length === 0) return alert('没有要更新的字段');

    const data = await api('/users/info', 'PUT', body);
    if (!data) return;
    if (data.code === 0) {
        alert(data.msg || '资料已更新');
        await openProfile();
    } else {
        alert(data.msg || '更新失败');
    }
}

function closeProfile() {
    $('profile-modal').classList.add('hidden');
}

function logout() {
    manualClose = true;
    resetSession();
    localStorage.removeItem('token');
    token = '';
    currentUser = null;
    $('auth-btn').disabled = false;
    $('name-input').value = '';
    $('chat-page').classList.add('hidden');
    $('auth-page').classList.remove('hidden');
    $('phone-input').value = '';
    $('password-input').value = '';
}

// ===== 返回（移动端） =====
$('back-btn').addEventListener('click', () => {
    $('chat-page').classList.remove('show-chat');
});

// ===== Emoji 表情 =====
const EMOJIS = ['😀','😁','😂','🤣','😊','😍','😘','😜','🤔','😎','😭','😅','😳','🙄','😴','🥰','😇','🤗','🤩','🥳','😡','🤬','👍','👎','🙏','👏','💪','🤝','❤️','🎉','🎂','🌹','☕','🍺','🐶','🐱','🔥','✨','🌙','☀️'];

function renderEmojiPanel() {
    const panel = $('emoji-panel');
    panel.innerHTML = '';
    EMOJIS.forEach((e) => {
        const span = document.createElement('span');
        span.className = 'emoji-item';
        span.textContent = e;
        span.onclick = () => insertEmoji(e);
        panel.appendChild(span);
    });
}

function insertEmoji(emoji) {
    const input = $('message-input');
    if (input.disabled) return;
    input.value += emoji;
    input.focus();
}

$('emoji-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    if (!currentChat) return;
    $('emoji-panel').classList.toggle('hidden');
});

$('message-input').addEventListener('click', () => {
    $('emoji-panel').classList.add('hidden');
});

document.addEventListener('click', (e) => {
    const panel = $('emoji-panel');
    if (!panel.classList.contains('hidden') && !panel.contains(e.target) && e.target !== $('emoji-btn')) {
        panel.classList.add('hidden');
    }
});

renderEmojiPanel();

// ===== 图片消息 =====
$('image-btn').addEventListener('click', () => {
    if (!currentChat) return;
    $('image-input').click();
});

$('image-input').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    e.target.value = ''; // 清空，允许重复选同一张图
    const chat = currentChat;
    const { signal } = session;
    if (!file || !chat) return;

    const url = await uploadFile(file);
    if (url && !signal.aborted) await sendChatMessage(chat, url, 2);
});

// ===== 群成员与群设置管理 =====
$('group-members-btn').addEventListener('click', openGroupMembers);
$('close-group-members-btn').addEventListener('click', closeGroupSettings);
$('add-member-btn').addEventListener('click', openAddMember);
$('close-add-member-btn').addEventListener('click', () => {
    $('add-member-modal').classList.add('hidden');
});
$('save-group-name-btn').addEventListener('click', saveGroupName);
$('quit-group-btn').addEventListener('click', quitCurrentGroup);

function closeGroupSettings() {
    groupSettings = null;
    $('group-members-modal').classList.add('hidden');
    $('add-member-modal').classList.add('hidden');
    $('group-members-list').innerHTML = '';
    $('add-member-friend-list').innerHTML = '';
    $('edit-group-name-input').value = '';
}

function isActiveGroup(settings) {
    return settings && settings === groupSettings && settings.chat === currentChat;
}

async function openGroupMembers() {
    if (!currentChat || currentChat.type !== 'group') return;
    const settings = { chat: currentChat };
    groupSettings = settings;
    const data = await api(`/group/members?room_id=${encodeURIComponent(settings.chat.id)}`);
    if (!data || !isActiveGroup(settings)) return;
    if (data.code !== 0) {
        closeGroupSettings();
        return alert(data.msg || '获取失败');
    }

    const members = data.data || [];
    const uid = myUID();
    const me = members.find((m) => Number(m.uid) === uid);
    const role = me ? me.role : 0;
    settings.memberUIDs = new Set(members.map((m) => Number(m.uid)));

    members.forEach((m) => {
        userMap[m.uid] = m.name || `用户${m.uid}`;
    });
    renderGroupMembers(members, settings, role);

    const canManage = role === 1 || role === 2;
    $('group-edit-area').classList.toggle('hidden', !canManage);
    $('add-member-btn').classList.toggle('hidden', !canManage);
    $('edit-group-name-input').value = settings.chat.name || '';
    // 后端规定群主不能退群，仅普通成员和管理员显示退群按钮
    $('quit-group-btn').classList.toggle('hidden', !(role === 2 || role === 3));

    $('group-members-modal').classList.remove('hidden');
}

function renderGroupMembers(members, settings, role) {
    const list = $('group-members-list');
    list.innerHTML = '';
    const uid = myUID();

    members.forEach((m) => {
        const div = document.createElement('div');
        div.className = 'member-item';
        const name = m.name || `用户${m.uid}`;
        const roleName = m.role === 1 ? '群主' : m.role === 2 ? '管理员' : '';
        div.innerHTML = `
            ${avatarHTML(m.avatar, name)}
            <span class="name">${escapeHTML(name)}${roleName ? ` <small>(${roleName})</small>` : ''}</span>
        `;

        // 与后端严格对齐：群主可踢除群主外所有人，管理员只能踢普通成员（role === 3）
        const canKick = Number(m.uid) !== uid && (
            (role === 1 && m.role !== 1) ||
            (role === 2 && m.role === 3)
        );
        if (canKick) {
            const btn = document.createElement('button');
            btn.className = 'item-btn gray';
            btn.textContent = '踢出';
            btn.onclick = () => removeMember(settings, m.uid, name);
            div.appendChild(btn);
        }
        list.appendChild(div);
    });
}

async function saveGroupName() {
    const settings = groupSettings;
    if (!isActiveGroup(settings)) return;
    const chat = settings.chat;
    const name = $('edit-group-name-input').value.trim();
    if (!name) return alert('群名称不能为空');

    const data = await api('/group/update', 'POST', { room_id: chat.id, name });
    if (!data) return;
    if (data.code === 0) {
        if (currentChat === chat) {
            chat.name = name;
            $('chat-header-name').textContent = `${name}（群聊）`;
            alert(data.msg || '群名称已更新');
        }
        if (roomMap[chat.id]) roomMap[chat.id].name = name;
        await loadGroups();
    } else {
        alert(data.msg || '修改群名称失败');
    }
}

async function removeMember(settings, targetUID, targetName) {
    if (!isActiveGroup(settings)) return;
    if (!confirm(`确定将「${targetName}」移出群聊吗？`)) return;
    const data = await api('/group/remove', 'POST', { room_id: settings.chat.id, target_uid: targetUID });
    if (!data || !isActiveGroup(settings)) return;
    if (data.code === 0) {
        alert('已移除');
        await openGroupMembers();
    } else {
        alert(data.msg || '移除失败');
    }
}

async function quitCurrentGroup() {
    if (!isActiveGroup(groupSettings)) return;
    const chat = groupSettings.chat;
    if (!confirm(`确定退出群聊「${chat.name}」吗？`)) return;

    const roomID = chat.id;
    const key = chatKey(chat);
    const data = await api('/group/quit', 'POST', { room_id: roomID });
    if (!data) return;
    if (data.code === 0) {
        alert(data.msg || '已退群');
        delete roomMap[roomID];
        delete unreadChats[key];
        delete messages[key];
        delete historyState[key];
        delete drafts[key];
        if (currentChat && chatKey(currentChat) === key) resetChatArea();
        await loadGroups();
    } else {
        alert(data.msg || '退群失败');
    }
}

function openAddMember() {
    const settings = groupSettings;
    if (!isActiveGroup(settings) || !settings.memberUIDs) return;
    const list = $('add-member-friend-list');
    list.innerHTML = '';
    const candidates = friends.filter((f) => !settings.memberUIDs.has(Number(f.uid)));
    if (candidates.length === 0) {
        list.innerHTML = `<div class="empty-tip">${friends.length === 0 ? '暂无好友可添加' : '所有好友都已在群中'}</div>`;
    } else {
        candidates.forEach((f) => {
            const div = document.createElement('div');
            div.className = 'member-item';
            const name = f.name || `用户${f.uid}`;
            div.innerHTML = `${avatarHTML(f.avatar, name)}<span class="name">${escapeHTML(name)}</span>`;
            const btn = document.createElement('button');
            btn.className = 'item-btn';
            btn.textContent = '添加';
            btn.onclick = () => addMember(settings, f.uid);
            div.appendChild(btn);
            list.appendChild(div);
        });
    }
    $('add-member-modal').classList.remove('hidden');
}

async function addMember(settings, targetUID) {
    if (!isActiveGroup(settings)) return;
    const data = await api('/group/add', 'POST', { room_id: settings.chat.id, target_uid: targetUID });
    if (!data || !isActiveGroup(settings)) return;
    if (data.code === 0) {
        alert('已添加');
        $('add-member-modal').classList.add('hidden');
        await openGroupMembers();
    } else {
        alert(data.msg || '添加失败');
    }
}

// ===== 头像与通用文件上传 =====
$('upload-avatar-btn').addEventListener('click', () => $('avatar-input').click());

$('avatar-input').addEventListener('change', async (e) => {
    const { signal } = session;
    const file = e.target.files[0];
    e.target.value = '';
    if (!file) return;
    const url = await uploadFile(file);
    if (!url || signal.aborted) return;
    const upd = await api('/users/info', 'PUT', { avatar: url });
    if (!upd) return;
    if (upd.code === 0) {
        alert('头像已更新');
        await openProfile();
    } else {
        alert(upd.msg || '更新失败');
    }
});

$('upload-group-avatar-btn').addEventListener('click', () => $('group-avatar-input').click());

$('group-avatar-input').addEventListener('change', async (e) => {
    const settings = groupSettings;
    const { signal } = session;
    const file = e.target.files[0];
    e.target.value = '';
    if (!file || !isActiveGroup(settings)) return;
    const url = await uploadFile(file);
    if (!url || signal.aborted) return;
    const upd = await api('/group/update', 'POST', { room_id: settings.chat.id, avatar: url });
    if (!upd) return;
    if (upd.code === 0) {
        alert('群头像已更新');
        await loadGroups();
    } else {
        alert(upd.msg || '更新失败');
    }
});

async function uploadFile(file) {
    if (file.size > MAX_UPLOAD_SIZE) {
        alert('图片不能超过 5MB');
        return null;
    }
    const dotIdx = file.name.lastIndexOf('.');
    const ext = dotIdx >= 0 ? file.name.slice(dotIdx).toLowerCase() : '';
    if (!ALLOWED_IMAGE_EXTS.includes(ext)) {
        alert('仅支持 jpg/jpeg/png/gif/webp 格式的图片');
        return null;
    }

    const formData = new FormData();
    formData.append('file', file);
    const data = await api('/file/upload', 'POST', formData);
    if (!data) return null;
    if (data.code === 0) return data.data.url;
    alert(data.msg || '上传失败');
    return null;
}

// ===== 启动 =====
(async function init() {
    if (token) {
        $('auth-btn').disabled = true;
        const data = await api('/users/info', 'GET', null, { skipAuthRedirect: true });
        if (!data) return;
        $('auth-btn').disabled = false;
        if (data.code === 0) {
            currentUser = data.data;
            await enterChat();
            return;
        }
        localStorage.removeItem('token');
        token = '';
    }
    $('auth-page').classList.remove('hidden');
    $('chat-page').classList.add('hidden');
})();
