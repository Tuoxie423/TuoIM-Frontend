// 在独立的 JS 上下文里运行实际页面脚本，不接触真实服务器、本地存储或计时器。
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const vm = require('node:vm');

const script = new vm.Script(readFileSync(join(__dirname, '../app.js'), 'utf8'), { filename: 'app.js' });
const html = readFileSync(join(__dirname, '../index.html'), 'utf8');
const ok = (data) => ({ code: 0, data });
const deferred = () => Promise.withResolvers();

function element(hidden = false) {
    const classes = new Set(hidden ? ['hidden'] : []);
    return {
        children: [], events: {}, value: '', disabled: false, scrollHeight: 0, scrollTop: 0,
        addEventListener(type, fn) { this.events[type] = fn; },
        appendChild(el) { this.children.push(el); },
        set innerHTML(v) { this.children = []; this.html = v; },
        get innerHTML() { return this.html; },
        classList: {
            add: (c) => classes.add(c),
            remove: (c) => classes.delete(c),
            contains: (c) => classes.has(c),
            toggle(c, on = !classes.has(c)) { if (on) classes.add(c); else classes.delete(c); },
        },
    };
}

function makeApp(handler) {
    const dom = {};
    for (const [tag, id] of html.matchAll(/<[^>]+?\sid="([^"]+)"[^>]*>/g)) {
        dom[id] = element(tag.includes('hidden'));
    }
    const calls = [];
    const alerts = [];
    const context = vm.createContext({
        AbortController, FormData, console,
        location: { protocol: 'http:', hostname: 'localhost', port: '8000' },
        localStorage: { getItem() {}, setItem() {}, removeItem() {} },
        document: { getElementById: id => dom[id], createElement: () => element(), addEventListener() {} },
        alert: msg => alerts.push(msg), confirm: () => true,
        setTimeout: fn => setTimeout(fn, 0), clearTimeout, setInterval() {}, clearInterval() {},
        WebSocket: class { close() {} },
        async fetch(url, { method, headers, body, signal }) {
            const call = {
                path: url.split('/api')[1], method, token: headers.Authorization, signal,
                body: typeof body === 'string' ? JSON.parse(body) : body,
            };
            calls.push(call);
            // 即使已取消，也允许模拟已在传输途中的旧响应到达。
            const result = await handler(call);
            return { status: result.status || 200, json: async () => result };
        },
    });
    script.runInContext(context);
    vm.runInContext("token = 'UA'; currentUser = { ID: 1, name: 'A' };", context);
    return {
        calls, dom, alerts,
        run: code => vm.runInContext('(async () => {' + code + '})()', context),
        upload: id => dom[id].events.change({ target: { files: [new File(['a'], 'a.jpg')] } }),
    };
}

module.exports = { makeApp, ok, deferred };
