// ==UserScript==
// @name         智慧教育平台·师范免试研修助手
// @namespace    https://github.com/haycel07/smartedu-mianshi-helper
// @version      1.0.4
// @description  国家智慧教育公共服务平台(师范生免试认定改革线上教师教育专题培训课程)辅助脚本: 后台/小窗持续播放、源头屏蔽断点弹窗并上报完成态、自动切课、多课程 URL 队列自动连播
// @author       haycel07
// @license      MIT
// @homepageURL  https://github.com/haycel07/smartedu-mianshi-helper
// @supportURL   https://github.com/haycel07/smartedu-mianshi-helper/issues
// @match        https://www.smartedu.cn/jiaoshi/*
// @match        https://jiaoshi.smartedu.cn/*
// @match        https://basic.smartedu.cn/teacherTraining/*
// @run-at       document-idle
// @grant        none
// ==/UserScript==

(function () {
    'use strict';

    /******************** 1. 配置与持久化状态 ********************/
    const CONFIG = {
        playbackRate: 2.0,          // 倍速 (平台限制最高 2.0x)
        muted: true,                // 静音播放 (保证后台/小窗自动播放不被浏览器拦截)
        mode: 'watch',              // 'watch' = 挂机观看 | 'instant' = 秒过
        autoSkipMarkers: true,      // 源头屏蔽视频断点弹窗并在学时同步包上报完成态 (status: "2")
        scanIntervalMs: 2000,
        switchDelayMs: 5000,        // 单课播完后等待上报再切下一课
        storageKey: 'se_helper_state',
        pinsKey: 'se_helper_pins',
        markersKey: 'se_helper_markers',
        reloadKey: 'se_helper_reload',
        // 课程队列: 当前课程全部课时完成后，按顺序自动跳转下一门课
        courseUrls: [
            'https://basic.smartedu.cn/teacherTraining/courseIndex?courseId=dfc9ad99-2ab7-4c37-ad89-db876b529bea',
            'https://basic.smartedu.cn/teacherTraining/courseIndex?courseId=53e08176-959a-4ea4-8597-93905771bf93',
            'https://basic.smartedu.cn/teacherTraining/courseIndex?courseId=37f74ed0-824e-437c-a725-92fb62abe0a7',
            'https://basic.smartedu.cn/teacherTraining/courseIndex?courseId=87ae11e3-efe3-4d52-b7e2-fbec7ee3f8fb',
            'https://basic.smartedu.cn/teacherTraining/courseIndex?courseId=5f1962eb-74ae-4c4b-8fd6-3afbfef8e504',
            'https://basic.smartedu.cn/teacherTraining/courseIndex?courseId=b367a881-37d0-4b02-92cc-a0131c6f913b',
            'https://basic.smartedu.cn/teacherTraining/courseIndex?courseId=e91ec57a-f9b6-4b38-bdd8-65d6efc1b84d',
            'https://basic.smartedu.cn/teacherTraining/courseIndex?courseId=e1d6a904-5adb-449b-af06-910445827c26',
        ],
    };

    function readJson(storage, key, fallback) {
        try { return JSON.parse(storage.getItem(key)) || fallback; } catch { return fallback; }
    }
    function writeJson(storage, key, val) {
        try { storage.setItem(key, JSON.stringify(val)); } catch (e) {}
    }

    const state = loadState();
    function loadState() {
        const s = readJson(localStorage, CONFIG.storageKey, null);
        if (s) {
            CONFIG.mode = s.mode === 'instant' ? 'instant' : 'watch';
            CONFIG.playbackRate = s.rate || CONFIG.playbackRate;
            return { running: !!s.running };
        }
        return { running: false };
    }
    function saveState() {
        writeJson(localStorage, CONFIG.storageKey, {
            running: state.running,
            mode: CONFIG.mode,
            rate: CONFIG.playbackRate,
        });
    }

    /******************** 2. 防切后台/小窗暂停 ********************/
    (function installVisibilityGuard() {
        try {
            Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
            Object.defineProperty(document, 'webkitHidden', { get: () => false, configurable: true });
            Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
            document.hasFocus = () => true;
            const stop = e => e.stopImmediatePropagation();
            window.addEventListener('blur', stop, true);
            window.addEventListener('visibilitychange', stop, true);
            document.addEventListener('visibilitychange', stop, true);
            document.addEventListener('webkitvisibilitychange', stop, true);
        } catch (e) {}
    })();

    /******************** 3. 网络劫持与状态上报 ********************/
    const KEY_API_REG = /study_details|resource_learning_positions|progress\/actions/;
    const POS_API_REG = /resource_learning_positions\/([0-9a-f-]{36})\/(\d+)/i;
    const EVENTS_API_REG = /(?:\/activitys\/([0-9a-f-]{36}))?\/resources\/([0-9a-f-]{36})\/activity_events\.json/i;

    const captured = { vid: null, uid: null, auth: {}, url: null, method: null };
    const pinnedPositions = readJson(localStorage, CONFIG.pinsKey, {});   // vid -> 锁定秒数
    const pinnedMarkers = readJson(localStorage, CONFIG.markersKey, {});  // vid -> [markerTime, ...]
    const pinAcked = {};
    const pinSetAt = {};
    const markerAcked = {};
    const courseVids = new Set();          // 当前页面会话中实际属于本课程的 vid
    const activityResources = {};          // activityId -> Set(resourceId)
    const syncedVids = new Set();          // 已随 study_details / progress/actions 发出过完成态的 vid
    const keyResponses = [];
    const recentApiCalls = [];

    function savePins() { writeJson(localStorage, CONFIG.pinsKey, pinnedPositions); }
    function saveMarkers() { writeJson(localStorage, CONFIG.markersKey, pinnedMarkers); }

    function observeApi(url, method) {
        if (!url || /\.(js|css|png|jpg|svg|woff2?|m3u8|ts)(\?|$)/i.test(url)) return;
        if (!/^(https?:)?\/\//.test(url) && !url.startsWith('/')) return;
        recentApiCalls.push({ t: new Date().toLocaleTimeString(), method: method || 'GET', url: url.slice(0, 180) });
        if (recentApiCalls.length > 20) recentApiCalls.shift();
    }

    function recordKeyResp(url, status, respText) {
        keyResponses.push({
            t: new Date().toLocaleTimeString(),
            url: (url || '').slice(0, 90),
            status,
            resp: (respText || '').slice(0, 240),
        });
        if (keyResponses.length > 8) keyResponses.shift();
        if (status >= 400) log(`关键接口异常 HTTP ${status}:`, (url || '').slice(0, 60));
    }

    function recordPositionMeta(url, method) {
        const m = url && url.match(POS_API_REG);
        if (!m) return;
        captured.vid = m[1];
        captured.uid = m[2];
        courseVids.add(m[1]);
        const mtd = (method || 'GET').toUpperCase();
        if (mtd !== 'GET') {
            captured.url = url;
            captured.method = mtd;
        }
    }

    // 解析 activity_events.json 中的断点时间并保存
    function captureActivityEvents(url, respText) {
        const m = url && url.match(EVENTS_API_REG);
        if (!m || !respText) return;
        const aid = m[1];
        const vid = m[2];
        courseVids.add(vid);
        if (aid) {
            if (!activityResources[aid]) activityResources[aid] = new Set();
            activityResources[aid].add(vid);
        }
        try {
            const list = JSON.parse(respText);
            if (!Array.isArray(list)) return;
            const times = [];
            for (const item of list) {
                if (!item || item.condition_params == null) continue;
                const cp = typeof item.condition_params === 'string'
                    ? JSON.parse(item.condition_params)
                    : item.condition_params;
                if (cp && cp.time != null && !times.includes(cp.time)) times.push(cp.time);
            }
            if (times.length) {
                pinnedMarkers[vid] = times;
                saveMarkers();
                log(`捕获并屏蔽视频断点 x${times.length} vid=${vid.slice(0, 8)}… → [${times.join(', ')}]`);
            }
        } catch (e) {}
    }

    // 改写 resource_learning_positions 进度报文 (借船出海: 复用页面自身一次性 Authorization)
    function rewritePositionBody(url, body) {
        const m = url && url.match(POS_API_REG);
        if (!m) return body;
        const vid = m[1];
        if (pinnedPositions[vid] == null) return body;
        try {
            const obj = JSON.parse(body);
            if (typeof obj.position !== 'number') return body;
            obj.position = pinnedPositions[vid];
            if (!pinAcked[vid]) {
                pinAcked[vid] = Date.now();
                log(`页面已携带锁定进度上报 vid=${vid.slice(0, 8)}… ✓`);
            }
            return JSON.stringify(obj);
        } catch { return body; }
    }

    // 改写 study_details / progress/actions 学时同步报文: 仅同步属于本课程的资源与章节完成态
    function patchStudyDetailBody(body) {
        const hasPins = Object.keys(pinnedPositions).length > 0;
        const hasMarkers = CONFIG.autoSkipMarkers && Object.keys(pinnedMarkers).length > 0;
        if (!hasPins && !hasMarkers) return body;
        try {
            const obj = JSON.parse(body);
            if (!obj.ext_info) return body;
            const ext = JSON.parse(obj.ext_info);

            const lastMap = ext.activity_last_learning_resource || {};
            const knownInCourse = new Set([
                ...courseVids,
                ...Object.keys(ext.resource_max_pos || {}),
                ...Object.keys(ext.resource_progress || {}),
                ...Object.values(lastMap),
            ]);
            if (captured.vid) knownInCourse.add(captured.vid);

            for (const vid of knownInCourse) {
                if (pinnedPositions[vid] != null) {
                    ext.resource_max_pos = ext.resource_max_pos || {};
                    ext.resource_max_pos[vid] = ext.resource_max_pos[vid]
                        ? { ...ext.resource_max_pos[vid], pos: pinnedPositions[vid] }
                        : { pos: pinnedPositions[vid], type: 'video' };
                    ext.resource_progress = ext.resource_progress || {};
                    ext.resource_progress[vid] = 2;
                    syncedVids.add(vid);
                }
                if (CONFIG.autoSkipMarkers && Array.isArray(pinnedMarkers[vid]) && pinnedMarkers[vid].length) {
                    ext.activity_event = ext.activity_event || {};
                    ext.activity_event[vid] = ext.activity_event[vid] || {};
                    for (const t of pinnedMarkers[vid]) {
                        ext.activity_event[vid][String(t)] = { status: '2' };
                    }
                    if (!markerAcked[vid]) {
                        markerAcked[vid] = Date.now();
                        log(`学时同步已上报断点完成态 vid=${vid.slice(0, 8)}… (${pinnedMarkers[vid].join(', ')}) ✓`);
                    }
                }
            }

            // 同步更新 activity_progress: 当某章节/活动下已知资源全部为 2 时，将该活动也标为 2
            ext.activity_progress = ext.activity_progress || {};
            const resProg = ext.resource_progress || {};
            for (const [aid, rid] of Object.entries(lastMap)) {
                if (!activityResources[aid]) activityResources[aid] = new Set();
                if (rid) activityResources[aid].add(rid);
            }
            for (const [aid, rids] of Object.entries(activityResources)) {
                const list = [...rids];
                if (list.length && list.every(rid => resProg[rid] === 2)) {
                    ext.activity_progress[aid] = 2;
                }
            }

            obj.ext_info = JSON.stringify(ext);
            return JSON.stringify(obj);
        } catch { return body; }
    }

    function transformBody(url, body) {
        if (!url || !body || typeof body !== 'string') return body;
        if (url.includes('resource_learning_positions')) return rewritePositionBody(url, body);
        if (/study_details|progress\/actions/.test(url)) return patchStudyDetailBody(body);
        return body;
    }

    // 劫持 XMLHttpRequest
    const xhrRespTextDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'responseText');
    const xhrRespDesc = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'response');
    function readRawXhrText(xhr) {
        try {
            if (xhr.responseType && xhr.responseType !== 'text') {
                const raw = xhrRespDesc && xhrRespDesc.get ? xhrRespDesc.get.call(xhr) : xhr.response;
                return typeof raw === 'string' ? raw : JSON.stringify(raw);
            }
            return xhrRespTextDesc && xhrRespTextDesc.get ? xhrRespTextDesc.get.call(xhr) : xhr.responseText;
        } catch { return ''; }
    }

    const XO = XMLHttpRequest.prototype.open;
    const XS = XMLHttpRequest.prototype.send;
    const XH = XMLHttpRequest.prototype.setRequestHeader;
    XMLHttpRequest.prototype.open = function (m, u) {
        this.__method = m;
        this.__url = u;
        return XO.apply(this, arguments);
    };
    XMLHttpRequest.prototype.setRequestHeader = function (k, v) {
        if (/^(sdp-app-id|authorization)$/i.test(k)) captured.auth[k] = v;
        return XH.apply(this, arguments);
    };
    XMLHttpRequest.prototype.send = function (data) {
        const url = this.__url;
        observeApi(url, this.__method);
        recordPositionMeta(url, this.__method);
        if (url) {
            const isKey = KEY_API_REG.test(url);
            const isEvents = EVENTS_API_REG.test(url);
            if (isEvents && CONFIG.autoSkipMarkers) {
                try {
                    Object.defineProperty(this, 'responseText', { configurable: true, get: () => '[]' });
                    Object.defineProperty(this, 'response', {
                        configurable: true,
                        get: () => (this.responseType === 'json' ? [] : '[]'),
                    });
                } catch (e) {}
            }
            if (isKey || isEvents) {
                this.addEventListener('load', () => {
                    if (isKey) recordKeyResp(url, this.status, this.responseText);
                    if (isEvents && this.status >= 200 && this.status < 400) {
                        captureActivityEvents(url, readRawXhrText(this));
                    }
                });
                if (isKey) this.addEventListener('error', () => recordKeyResp(url, 0, 'network error'));
            }
        }
        return XS.call(this, transformBody(url, data));
    };

    // 劫持 fetch
    const OF = window.fetch;
    window.fetch = function (input, init) {
        try {
            const url = typeof input === 'string' ? input : (input && input.url);
            const method = init && init.method;
            observeApi(url, method);
            recordPositionMeta(url, method);
            const h = init && init.headers;
            if (h instanceof Headers) h.forEach((v, k) => { if (/^(sdp-app-id|authorization)$/i.test(k)) captured.auth[k] = v; });
            else if (Array.isArray(h)) h.forEach(([k, v]) => { if (/^(sdp-app-id|authorization)$/i.test(k)) captured.auth[k] = v; });
            else if (h) Object.entries(h).forEach(([k, v]) => { if (/^(sdp-app-id|authorization)$/i.test(k)) captured.auth[k] = v; });

            if (init && init.body) init.body = transformBody(url, init.body);

            if (url && EVENTS_API_REG.test(url) && CONFIG.autoSkipMarkers) {
                return OF.apply(this, arguments).then(r => {
                    if (!r.ok) return r;
                    return r.clone().text().then(t => {
                        captureActivityEvents(url, t);
                        return new Response('[]', {
                            status: 200,
                            statusText: 'OK',
                            headers: { 'Content-Type': 'application/json' },
                        });
                    }).catch(() => r);
                });
            }
            if (url && KEY_API_REG.test(url)) {
                return OF.apply(this, arguments).then(r => {
                    r.clone().text().then(t => recordKeyResp(url, r.status, t)).catch(() => {});
                    return r;
                });
            }
        } catch (e) {}
        return OF.apply(this, arguments);
    };

    /******************** 4. 控制面板 (现代悬浮卡片 UI) ********************/
    const styleEl = document.createElement('style');
    styleEl.textContent = `
        #se-helper-panel {
            position: fixed; top: 80px; right: 16px; z-index: 999999; width: 288px;
            background: rgba(255, 255, 255, 0.94); backdrop-filter: blur(12px);
            border: 1px solid rgba(15, 23, 42, 0.10); border-radius: 12px;
            box-shadow: 0 10px 30px rgba(15, 23, 42, 0.14);
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
            font-size: 12.5px; color: #0f172a; overflow: hidden; user-select: none;
        }
        #se-hp-head {
            display: flex; align-items: center; justify-content: space-between;
            padding: 10px 12px; cursor: move;
            background: linear-gradient(135deg, #f8fafc 0%, #eef2ff 100%);
            border-bottom: 1px solid rgba(15, 23, 42, 0.06);
        }
        .se-hp-title { display: flex; align-items: center; gap: 6px; font-weight: 600; font-size: 13px; color: #1e293b; }
        .se-hp-dot { width: 8px; height: 8px; border-radius: 50%; background: #94a3b8; transition: background .2s; }
        .se-hp-dot.running { background: #2563eb; box-shadow: 0 0 0 3px rgba(37, 99, 235, 0.18); }
        .se-hp-dot.done { background: #10b981; box-shadow: 0 0 0 3px rgba(16, 185, 129, 0.18); }
        .se-hp-head-right { display: flex; align-items: center; gap: 6px; }
        #se-hp-queue {
            font-size: 11px; padding: 1px 6px; border-radius: 999px;
            background: rgba(37, 99, 235, 0.10); color: #1d4ed8; font-weight: 500; display: none;
        }
        #se-hp-collapse {
            width: 22px; height: 22px; border: none; border-radius: 6px; cursor: pointer;
            background: transparent; color: #64748b; font-size: 14px; line-height: 1;
            display: flex; align-items: center; justify-content: center;
        }
        #se-hp-collapse:hover { background: rgba(15, 23, 42, 0.06); color: #0f172a; }
        #se-hp-body { padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 9px; }
        #se-helper-panel.collapsed #se-hp-body { display: none; }
        .se-hp-status-row { display: flex; align-items: center; justify-content: space-between; font-size: 12px; }
        #se-hp-status { font-weight: 600; color: #64748b; }
        .se-hp-bar-wrap { height: 5px; background: #e2e8f0; border-radius: 999px; overflow: hidden; }
        #se-hp-bar { height: 100%; width: 0%; background: linear-gradient(90deg, #3b82f6, #10b981); transition: width .35s ease; }
        .se-hp-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
        .se-hp-field { display: flex; flex-direction: column; gap: 3px; }
        .se-hp-label { font-size: 11px; color: #64748b; }
        .se-hp-select {
            height: 28px; padding: 0 8px; border-radius: 7px; border: 1px solid #cbd5e1;
            background: #fff; color: #0f172a; font-size: 12px; outline: none; cursor: pointer;
        }
        .se-hp-select:focus { border-color: #3b82f6; }
        .se-hp-actions { display: grid; grid-template-columns: 1fr auto; gap: 8px; }
        .se-hp-btn {
            height: 30px; padding: 0 12px; border-radius: 7px; border: none; cursor: pointer;
            font-size: 12.5px; font-weight: 600; transition: all .15s ease;
        }
        #se-hp-toggle { background: #2563eb; color: #fff; }
        #se-hp-toggle:hover { background: #1d4ed8; }
        #se-hp-toggle.stop { background: #ef4444; }
        #se-hp-toggle.stop:hover { background: #dc2626; }
        #se-hp-diag { background: #f1f5f9; color: #334155; border: 1px solid #e2e8f0; }
        #se-hp-diag:hover { background: #e2e8f0; }
        #se-hp-log {
            max-height: 132px; overflow-y: auto; padding: 7px 8px; border-radius: 8px;
            background: #f8fafc; border: 1px solid #e2e8f0;
            font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
            font-size: 11px; line-height: 1.45; color: #475569; white-space: pre-wrap; user-select: text;
        }
    `;
    document.documentElement.appendChild(styleEl);

    const panel = document.createElement('div');
    panel.id = 'se-helper-panel';
    panel.innerHTML = `
        <div id="se-hp-head">
            <div class="se-hp-title">
                <span id="se-hp-dot" class="se-hp-dot"></span>
                <span>研修助手</span>
            </div>
            <div class="se-hp-head-right">
                <span id="se-hp-queue"></span>
                <button id="se-hp-collapse" title="折叠/展开">−</button>
            </div>
        </div>
        <div id="se-hp-body">
            <div class="se-hp-status-row">
                <span style="color:#64748b;">当前状态</span>
                <span id="se-hp-status">待机</span>
            </div>
            <div class="se-hp-bar-wrap"><div id="se-hp-bar"></div></div>
            <div class="se-hp-grid">
                <label class="se-hp-field">
                    <span class="se-hp-label">运行模式</span>
                    <select id="se-hp-mode" class="se-hp-select">
                        <option value="watch">挂机观看</option>
                        <option value="instant">秒过</option>
                    </select>
                </label>
                <label class="se-hp-field">
                    <span class="se-hp-label">播放倍速</span>
                    <select id="se-hp-rate" class="se-hp-select">
                        <option value="1">1.0x</option>
                        <option value="1.5">1.5x</option>
                        <option value="2">2.0x</option>
                    </select>
                </label>
            </div>
            <div class="se-hp-actions">
                <button id="se-hp-toggle" class="se-hp-btn">开始运行</button>
                <button id="se-hp-diag" class="se-hp-btn">诊断</button>
            </div>
            <div id="se-hp-log"></div>
        </div>`;
    document.documentElement.appendChild(panel);

    const $ = id => panel.querySelector('#' + id);
    const statusEl = $('se-hp-status');
    const dotEl = $('se-hp-dot');
    const barEl = $('se-hp-bar');
    const queueEl = $('se-hp-queue');
    const logEl = $('se-hp-log');
    const toggleBtn = $('se-hp-toggle');
    const collapseBtn = $('se-hp-collapse');
    const rateSel = $('se-hp-rate');
    const modeSel = $('se-hp-mode');

    function updateProgressFromText(t) {
        const tm = t.match(/(\d{2}):(\d{2})\/(\d{2}):(\d{2})/);
        if (tm) {
            const cur = (+tm[1]) * 60 + (+tm[2]);
            const dur = (+tm[3]) * 60 + (+tm[4]);
            if (dur > 0) { barEl.style.width = Math.min(100, Math.round((cur / dur) * 100)) + '%'; return; }
        }
        const lm = t.match(/(\d+)\/(\d+)\s*完成/);
        if (lm && +lm[2] > 0) {
            barEl.style.width = Math.min(100, Math.round(((+lm[1]) / (+lm[2])) * 100)) + '%';
        } else if (t === '已完成') {
            barEl.style.width = '100%';
        }
    }

    function setStatus(t) {
        statusEl.textContent = t;
        dotEl.className = 'se-hp-dot';
        if (t === '待机') {
            statusEl.style.color = '#64748b';
        } else if (t === '已完成') {
            statusEl.style.color = '#059669';
            dotEl.classList.add('done');
        } else {
            statusEl.style.color = '#2563eb';
            dotEl.classList.add('running');
        }
        updateProgressFromText(t);
    }

    function refreshToggleUi() {
        toggleBtn.textContent = state.running ? '停止运行' : '开始运行';
        toggleBtn.classList.toggle('stop', state.running);
    }

    function panelLog(t) {
        const time = new Date().toLocaleTimeString();
        logEl.textContent += `[${time}] ${t}\n`;
        logEl.scrollTop = logEl.scrollHeight;
        if (logEl.textContent.length > 8000) logEl.textContent = logEl.textContent.slice(-4000);
    }
    function log(...args) { console.log('%c[研修助手]', 'color:#2563eb', ...args); panelLog(args.join(' ')); }

    rateSel.value = String(CONFIG.playbackRate);
    modeSel.value = CONFIG.mode;
    rateSel.onchange = () => { CONFIG.playbackRate = parseFloat(rateSel.value); saveState(); applyVideo(); };
    modeSel.onchange = () => {
        CONFIG.mode = modeSel.value;
        saveState();
        log('切换模式:', CONFIG.mode === 'instant' ? '秒过' : '挂机观看');
    };
    toggleBtn.onclick = () => {
        state.running = !state.running;
        saveState();
        refreshToggleUi();
        setStatus(state.running ? '运行中' : '待机');
        if (state.running) mainLoop(true);
    };
    collapseBtn.onclick = () => {
        const collapsed = panel.classList.toggle('collapsed');
        collapseBtn.textContent = collapsed ? '+' : '−';
    };
    $('se-hp-diag').onclick = diagnose;
    if (state.running) { refreshToggleUi(); setStatus('运行中'); }

    (function enableDrag() {
        const head = $('se-hp-head');
        let sx, sy, ox, oy, moving = false;
        head.onmousedown = e => {
            if (e.target.closest('button')) return;
            moving = true; sx = e.clientX; sy = e.clientY;
            const r = panel.getBoundingClientRect(); ox = r.left; oy = r.top;
            e.preventDefault();
        };
        document.addEventListener('mousemove', e => {
            if (!moving) return;
            panel.style.left = (ox + e.clientX - sx) + 'px';
            panel.style.top = (oy + e.clientY - sy) + 'px';
            panel.style.right = 'auto';
        });
        document.addEventListener('mouseup', () => { moving = false; });
    })();

    /******************** 5. 播放器与弹窗兜底 ********************/
    function findVideo() {
        return [...document.querySelectorAll('video')].find(v => v.offsetParent !== null || v.duration > 0) || null;
    }

    function applyVideo() {
        const v = findVideo();
        if (!v) return false;
        try {
            if (CONFIG.muted && !v.muted) v.muted = true;
            if (v.playbackRate !== CONFIG.playbackRate) v.playbackRate = CONFIG.playbackRate;
            if (v.paused && !v.ended) v.play().catch(() => {});
        } catch (e) {}
        return true;
    }

    function isInsideQuiz(el) {
        return !!(el && el.closest && el.closest('[class*="markerExercise"], [class*="ssessment"]'));
    }

    function clickPopups() {
        for (const btn of document.querySelectorAll('.fish-btn.fish-btn-primary, .fish-btn-primary')) {
            const text = (btn.innerText || '').trim();
            if (btn.offsetParent && !panel.contains(btn) && !isInsideQuiz(btn) && /知道了|确定|确认|继续|好的/.test(text)) {
                log('点击弹窗按钮:', text);
                btn.click();
                return true;
            }
        }
        const candidates = [...document.querySelectorAll('button, .el-button, .btn, a, span')]
            .filter(el => el.offsetParent !== null && el.children.length <= 3 && !panel.contains(el) && !isInsideQuiz(el));
        for (const el of candidates) {
            const text = (el.innerText || '').trim();
            if (text && text.length <= 6 && /继续学习|继续观看|我知道了|确定|确认|好的/.test(text)) {
                log('点击弹窗按钮(兜底):', text);
                el.click();
                return true;
            }
        }
        return false;
    }

    // 兜底答题: 处理脚本挂载前首屏已触发的断点练习或随堂测验
    let quizCooldown = 0;
    function handleQuizFallback() {
        if (!CONFIG.autoSkipMarkers || Date.now() < quizCooldown) return false;
        const quizRoot = [...document.querySelectorAll('[class*="markerExercise"], [class*="ssessment"]')]
            .find(el => el.offsetParent && !panel.contains(el));
        const opt = [...document.querySelectorAll('.nqti-check')].find(el => el.offsetParent);
        if (!quizRoot && !opt) return false;
        quizCooldown = Date.now() + 1800;

        const skipLink = [...document.querySelectorAll('[class*="markerExercise"] a')]
            .find(a => a.offsetParent && /跳过/.test((a.innerText || '').trim()));
        if (skipLink) { skipLink.click(); log('兜底答题: 跳过断点练习'); return true; }

        const scope = quizRoot || document;
        const directNext = [...scope.querySelectorAll('button, .fish-btn')]
            .find(b => b.offsetParent && !b.disabled && /^(完成|下一题)$/.test((b.innerText || '').trim()));
        if (directNext) { directNext.click(); log('兜底答题:', (directNext.innerText || '').trim()); return true; }

        if (opt) { opt.click(); log('兜底答题: 选择第一项'); }
        setTimeout(() => {
            const rootNow = [...document.querySelectorAll('[class*="markerExercise"], [class*="ssessment"]')]
                .find(el => el.offsetParent && !panel.contains(el)) || document;
            const btn = [...rootNow.querySelectorAll('button, .fish-btn')]
                .find(b => b.offsetParent && !b.disabled && /确定|提交|下一题|完成/.test((b.innerText || '').trim()));
            if (btn) { btn.click(); log('兜底答题:', (btn.innerText || '').trim()); }
        }, 450);
        return true;
    }

    /******************** 6. 课时列表与跨课程队列导航 ********************/
    function expandChapters() {
        const headers = [...document.querySelectorAll('.fish-collapse-item:not(.fish-collapse-item-active) .fish-collapse-header')]
            .filter(h => h.offsetParent);
        if (headers.length) {
            headers.forEach(h => h.click());
            log('展开折叠章节 x' + headers.length);
        }
    }

    function getLessons() {
        return [...document.querySelectorAll('.resource-item')]
            .filter(el => el.offsetParent && !panel.contains(el))
            .map(el => {
                const text = (el.innerText || '').replace(/\s+/g, ' ').trim();
                const done = !!el.querySelector('.icon_checkbox_fill') || /已学完|已完成/.test(text);
                const active = el.classList.contains('resource-item-active');
                return { el, text, done, active };
            });
    }

    function getCourseIdFromUrl(u) {
        try { return new URL(u, location.origin).searchParams.get('courseId') || ''; } catch { return ''; }
    }

    function getNextCourseInfo() {
        const list = Array.isArray(CONFIG.courseUrls) ? CONFIG.courseUrls.filter(Boolean) : [];
        if (!list.length) return null;
        const curCid = getCourseIdFromUrl(location.href);
        const curNorm = location.origin + location.pathname + location.search;
        const idx = list.findIndex(u => {
            const cid = getCourseIdFromUrl(u);
            if (curCid && cid) return curCid === cid;
            try { const p = new URL(u, location.origin); return (p.origin + p.pathname + p.search) === curNorm; } catch { return u === location.href; }
        });
        if (idx >= 0 && idx + 1 < list.length) {
            return { url: list[idx + 1], currentIndex: idx + 1, nextIndex: idx + 2, total: list.length };
        }
        return { url: null, currentIndex: idx + 1, total: list.length, isLast: idx === list.length - 1 };
    }

    /******************** 7. 主调度循环 ********************/
    let busy = false;
    let freshLoad = true;
    let transitionUntil = 0;
    let lastClickedLesson = null;
    let advancingVid = null;
    let courseAdvancing = false;
    let reloadCount = +(sessionStorage.getItem(CONFIG.reloadKey) || 0);

    function mainLoop(immediate = false) {
        if (busy) return;
        busy = true;
        setTimeout(tick, immediate ? 800 : 0);
        function tick() {
            if (!state.running) { busy = false; return; }
            try { step(); } catch (e) { log('异常:', e.message); }
            setTimeout(() => { busy = false; if (state.running) mainLoop(); }, CONFIG.scanIntervalMs);
        }
    }

    function clickLesson(lesson) {
        log('进入课时:', lesson.text.slice(0, 40));
        lastClickedLesson = lesson.el;
        transitionUntil = Date.now() + 4000;
        reloadCount = 0;
        sessionStorage.setItem(CONFIG.reloadKey, 0);
        captured.vid = null;
        advancingVid = null;
        lesson.el.click();
    }

    async function clickNextLesson() {
        expandChapters();
        await new Promise(r => setTimeout(r, 800));
        const lessons = getLessons();
        if (!lessons.length) return false;
        let idx = lastClickedLesson
            ? lessons.findIndex(l => l.el === lastClickedLesson || l.el.contains(lastClickedLesson) || lastClickedLesson.contains(l.el))
            : -1;
        if (idx < 0) idx = lessons.findIndex(l => l.active);
        for (let i = idx + 1; i < lessons.length; i++) {
            if (!lessons[i].done) { clickLesson(lessons[i]); return true; }
        }
        for (let i = 0; i < idx; i++) {
            if (!lessons[i].done) { clickLesson(lessons[i]); return true; }
        }
        return false;
    }

    function reloadOrFinish() {
        const lessons = getLessons();
        if (lessons.length && lessons.every(l => l.done)) {
            finishAll('本课程所有课时均已完成');
            return;
        }
        if (reloadCount >= 3) {
            finishAll('多次刷新后仍无下一课, 请检查是否有异常需手动处理', false);
            return;
        }
        reloadCount++;
        sessionStorage.setItem(CONFIG.reloadKey, reloadCount);
        // 若最后一课刚写入 pinnedPositions 但尚未随 study_details 发出，先轻切一次首课触发页面立即同步后再刷新
        const needFlush = captured.vid && pinnedPositions[captured.vid] != null && !syncedVids.has(captured.vid);
        if (needFlush && lessons.length > 1) {
            const other = lessons.find(l => !l.active) || lessons[0];
            if (other) {
                log('刷新前触发一次学时同步…');
                transitionUntil = Date.now() + 5000;
                other.el.click();
                setTimeout(() => location.reload(), 2500);
                return;
            }
        }
        log('刷新页面核对进度…');
        location.reload();
    }

    function finishAll(msg, allowNextCourse = true) {
        log(msg || '本课程所有课时已完成');
        if (allowNextCourse && !courseAdvancing) {
            const next = getNextCourseInfo();
            if (next && next.url) {
                courseAdvancing = true;
                setStatus(`准备跳转下一门课 (${next.nextIndex}/${next.total})…`);
                log(`3秒后自动跳转第 ${next.nextIndex}/${next.total} 门课`);
                sessionStorage.setItem(CONFIG.reloadKey, 0);
                setTimeout(() => { location.href = next.url; }, 3000);
                return;
            }
            if (next && next.isLast) {
                log(`队列全部 ${next.total} 门课程已全部完成 ✓`);
            }
        }
        state.running = false;
        saveState();
        refreshToggleUi();
        setStatus('已完成');
    }

    function step() {
        clickPopups();
        handleQuizFallback();
        if (Date.now() < transitionUntil) { applyVideo(); setStatus('切换中…'); return; }

        const video = findVideo();
        if (video) {
            if (freshLoad) {
                expandChapters();
                const lessons = getLessons();
                if (lessons.length) {
                    freshLoad = false;
                    const todo = lessons.find(l => !l.done);
                    if (!todo) { finishAll('本课程所有课时均已完成'); return; }
                    const active = lessons.find(l => l.active);
                    if (active !== todo) { clickLesson(todo); return; }
                }
            }

            applyVideo();
            const cur = video.currentTime || 0;
            const dur = video.duration || 0;

            if (CONFIG.mode === 'instant') {
                const vid = captured.vid;
                if (vid && dur > 0) {
                    const target = Math.max(Math.ceil(dur), 1);
                    if (!pinSetAt[vid]) pinSetAt[vid] = Date.now();
                    if (pinnedPositions[vid] == null || pinnedPositions[vid] < target) {
                        pinnedPositions[vid] = target;
                        pinSetAt[vid] = Date.now();
                        savePins();
                        log(`已挂载完成进度 vid=${vid.slice(0, 8)}… → ${target}s, 等待上报生效…`);
                    }
                    setStatus(`秒过等待生效 ${fmt(cur)}/${fmt(dur)}`);
                    const waited = Date.now() - pinSetAt[vid];
                    if ((pinAcked[vid] || waited > 20000) && advancingVid !== vid) {
                        advancingVid = vid;
                        log(pinAcked[vid] ? '进度已生效 ✓ 切换下一课' : '触发切课收尾上报 → 切换下一课');
                        transitionUntil = Date.now() + 4000;
                        setTimeout(() => { clickNextLesson().then(ok => { if (!ok) reloadOrFinish(); }); }, 1500);
                    }
                } else {
                    setStatus('秒过等待视频加载…');
                }
                return;
            }

            setStatus(`播放中 ${fmt(cur)}/${fmt(dur)}`);
            if (dur > 0 && (video.ended || cur >= dur - 0.5)) {
                log('本课播放完毕, 等待平台上报后切换下一课');
                transitionUntil = Date.now() + CONFIG.switchDelayMs + 8000;
                setTimeout(() => { clickNextLesson().then(ok => { if (!ok) reloadOrFinish(); }); }, CONFIG.switchDelayMs);
            }
            return;
        }

        // 无视频: 课程首页 / 目录列表页
        expandChapters();
        const lessons = getLessons();
        if (!lessons.length) { setStatus('未识别到课时'); return; }
        const todo = lessons.find(l => !l.done);
        setStatus(`列表 ${lessons.filter(l => l.done).length}/${lessons.length} 完成`);
        if (!todo) { finishAll('本课程所有课时均已完成'); return; }
        clickLesson(todo);
    }

    function fmt(s) {
        s = Math.floor(s);
        return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }

    /******************** 8. 诊断 ********************/
    function getUserId() {
        if (captured.uid) return captured.uid;
        const u = readJson(localStorage, 'X-EDU-WEB-USER', null);
        return u && u.user_id ? u.user_id : null;
    }

    function diagnose() {
        const lessons = getLessons();
        const info = {
            version: '1.0.4',
            url: location.href,
            mode: CONFIG.mode,
            courseQueue: getNextCourseInfo(),
            videos: [...document.querySelectorAll('video')].map(v => ({
                duration: v.duration, paused: v.paused, rate: v.playbackRate,
                muted: v.muted, currentTime: v.currentTime, visible: v.offsetParent !== null,
            })),
            lessonCount: lessons.length,
            doneCount: lessons.filter(l => l.done).length,
            captured: {
                vid: captured.vid,
                uid: getUserId(),
                hasAuth: Object.keys(captured.auth).length > 0,
                reportUrl: captured.url,
                reportMethod: captured.method,
            },
            pinnedPositions,
            pinnedMarkers,
            markerAcked,
            recentApiCalls: recentApiCalls.slice(-12),
            keyResponses,
        };
        const json = JSON.stringify(info, null, 2);
        console.log('[研修助手] 诊断信息:\n' + json);
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(json).then(
                () => log('诊断信息已复制到剪贴板'),
                () => log('自动复制失败, 请手动复制控制台 JSON'));
        }
        alert(`诊断完成 (v1.0.0):\n课时 ${info.doneCount}/${info.lessonCount} 已完成\n` +
              `捕获资源ID: ${info.captured.vid ? '是' : '否(先播放几秒)'}\n` +
              `捕获断点数: ${Object.keys(pinnedMarkers).length}\n\nJSON 已尝试复制到剪贴板。`);
    }

    /******************** 启动 ********************/
    const initQueue = getNextCourseInfo();
    if (initQueue && initQueue.currentIndex > 0) {
        queueEl.textContent = `队列 ${initQueue.currentIndex}/${initQueue.total}`;
        queueEl.style.display = 'inline-block';
    }
    log('脚本已加载 v1.0.4, 模式:', CONFIG.mode);
    if (state.running) mainLoop(true);
})();
