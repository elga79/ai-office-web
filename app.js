/* AI 비서실 웹 — 순수 HTML/CSS/JS (빌드 없음)
 *
 * 구성
 *  · Google Identity Services 로그인 → POST /api/auth/google → 세션 토큰(sessionStorage에만 저장)
 *  · 탭 1 비서실 지시 : 대상(뮤즈/피클) 선택 → 1회 질문 → 25초 폴링 → 답변 표시 즉시 ack
 *  · 탭 2 에이전트 채팅방 : 28초마다 /api/agent-chat/feed 동기화, 말풍선, 정리·되돌리기(화면 상태만)
 *  · 3인 구분 : 나(오른쪽 노랑 #FEE500) · 피클 AI(왼쪽 민트) · 메타 뮤즈(왼쪽 연보라)
 */
(function () {
  'use strict';

  var CONFIG = window.AI_OFFICE_CONFIG || {};
  var STORAGE = {
    session: 'aiOffice.session',
    turns: 'aiOffice.meetingTurns',
    mode: 'aiOffice.composerMode'
  };
  var POLL_DESK_MS = 25000;
  var POLL_ROOM_MS = 28000;
  var ANSWER_LIMIT = 12;

  var state = {
    token: null,
    email: null,
    expiresAt: 0,
    tab: 'desk',
    deskTarget: 'agent-room',
    mode: 'single',
    turns: 4,
    items: [],
    answers: [],
    pendingQuestion: null,
    hidden: {},          // 화면에서만 숨긴 항목 id
    tidy: false,         // 중계 배지 접기 (화면에서만)
    undo: [],            // 화면 상태 되돌리기 스택
    busy: false,
    deskTimer: null,
    roomTimer: null,
    lastSync: null
  };

  /* ── 작은 도우미 ───────────────────────────────── */
  function $(selector) { return document.querySelector(selector); }
  function h(tag, props, children) {
    var node = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (key) {
        if (key === 'class') node.className = props[key];
        else if (key === 'text') node.textContent = props[key];
        else if (key === 'dataset') Object.assign(node.dataset, props[key]);
        else if (key.slice(0, 2) === 'on') node.addEventListener(key.slice(2), props[key]);
        else if (props[key] !== null && props[key] !== undefined) node.setAttribute(key, props[key]);
      });
    }
    (children || []).forEach(function (child) {
      if (child === null || child === undefined) return;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    });
    return node;
  }

  function apiBase() {
    return String(CONFIG.RELAY_BASE_URL || '').replace(/\/+$/, '');
  }

  function configReady() {
    var id = String(CONFIG.GOOGLE_CLIENT_ID || '');
    var url = apiBase();
    return id.indexOf('YOUR_GOOGLE_CLIENT_ID') !== 0 && id.length > 0 &&
      url.length > 0 && url.indexOf('YOUR-RELAY') === -1;
  }

  function toast(message) {
    var node = $('#toast');
    node.textContent = message;
    node.hidden = false;
    window.clearTimeout(toast._timer);
    toast._timer = window.setTimeout(function () { node.hidden = true; }, 2600);
  }

  function timeLabel(iso) {
    if (!iso) return '';
    var date = new Date(iso);
    if (isNaN(date.getTime())) return '';
    return date.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
  }

  function sourceName(source) {
    if (source === 'pickle') return '피클 AI';
    if (source === 'agent-room') return '메타 뮤즈';
    return '나';
  }

  /* 자동 회의 머리말([자동 회의 n/m] 주제: …)을 떼고 주제 원문만 남긴다. */
  function stripMeetingHeader(text) {
    var value = String(text || '');
    var lines = value.split('\n');
    if (lines.length && /^\[자동 회의 \d+\/\d+\]/.test(lines[0])) {
      var first = lines[0].replace(/^\[자동 회의 \d+\/\d+\]\s*(주제:\s*)?/, '').trim();
      var rest = lines.slice(1).join('\n').trim();
      if (rest) return first ? first + '\n\n' + rest : rest;
      return first;
    }
    return value;
  }

  function meetingTopic(item) {
    return item && item.topic ? item.topic : stripMeetingHeader(item ? item.message : '');
  }

  function scheduleText(turns) {
    var out = [];
    for (var i = 0; i < turns; i += 1) out.push(i % 2 === 0 ? '뮤즈' : '피클');
    return out.join(' → ');
  }

  function isMeeting(item) {
    return Number(item && item.max_turns ? item.max_turns : 1) > 1;
  }

  function turnBadge(item) {
    if (!isMeeting(item)) return null;
    return h('span', {
      class: 'turn-badge',
      text: (item.turn_index || 1) + '/' + (item.max_turns || 1)
    });
  }

  /* ── API ───────────────────────────────────────── */
  function ApiError(status, message, payload) {
    this.status = status;
    this.message = message;
    this.payload = payload;
  }
  ApiError.prototype = Object.create(Error.prototype);

  function detailMessage(payload, fallback) {
    if (!payload) return fallback;
    var detail = payload.detail;
    if (typeof detail === 'string') return detail;
    if (Array.isArray(detail) && detail.length) {
      return detail.map(function (d) { return d.msg || JSON.stringify(d); }).join(' / ');
    }
    return fallback;
  }

  function api(path, options) {
    var opts = options || {};
    var headers = { 'Content-Type': 'application/json' };
    if (state.token) headers.Authorization = 'Bearer ' + state.token;

    return fetch(apiBase() + path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: 'no-store'
    }).then(function (response) {
      return response.json().catch(function () { return null; }).then(function (data) {
        if (response.status === 401) {
          handleExpiredSession(data);
          throw new ApiError(401, detailMessage(data, '세션이 만료되었어요.'));
        }
        if (!response.ok) {
          throw new ApiError(response.status, detailMessage(data, 'HTTP ' + response.status), data);
        }
        return data;
      });
    }, function () {
      throw new ApiError(0, '서버에 연결하지 못했어요. 잠시 뒤 다시 시도해 주세요.');
    });
  }

  /* ── 로그인 ────────────────────────────────────── */
  function loadSession() {
    try {
      var raw = sessionStorage.getItem(STORAGE.session);
      if (!raw) return null;
      var saved = JSON.parse(raw);
      if (!saved || !saved.token) return null;
      if (saved.expiresAt && Date.now() > saved.expiresAt) {
        sessionStorage.removeItem(STORAGE.session);
        return null;
      }
      return saved;
    } catch (err) {
      return null;
    }
  }

  function saveSession(payload) {
    var expiresAt = payload.expires_at ? new Date(payload.expires_at).getTime() : Date.now() + 24 * 3600 * 1000;
    var saved = { token: payload.token, email: payload.email, expiresAt: expiresAt };
    sessionStorage.setItem(STORAGE.session, JSON.stringify(saved));
    return saved;
  }

  function showLogin(message) {
    stopTimers();
    state.token = null;
    state.email = null;
    state.pendingQuestion = null;
    $('#app-screen').hidden = true;
    $('#login-screen').hidden = false;
    var error = $('#login-error');
    if (message) { error.textContent = message; error.hidden = false; }
    else { error.hidden = true; }
    if (!configReady()) {
      $('#login-config').hidden = false;
      $('#login-error').hidden = true;
    } else {
      $('#login-config').hidden = true;
      loadGoogleScript();
    }
  }

  function showApp() {
    $('#login-screen').hidden = true;
    $('#app-screen').hidden = false;
    $('#who').textContent = state.email || '';
    $('#who').title = state.email || '';
  }

  function handleExpiredSession(payload) {
    if (!state.token) return;
    sessionStorage.removeItem(STORAGE.session);
    showLogin(detailMessage(payload, '세션이 만료되었어요. 다시 로그인해 주세요.'));
  }

  function loadGoogleScript() {
    if (window.google && window.google.accounts && window.google.accounts.id) {
      renderGoogleButton();
      return;
    }
    if (document.getElementById('gsi-client')) return;
    var script = document.createElement('script');
    script.id = 'gsi-client';
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.onload = renderGoogleButton;
    script.onerror = function () {
      var error = $('#login-error');
      error.textContent = 'Google 로그인 스크립트를 불러오지 못했어요. 네트워크를 확인해 주세요.';
      error.hidden = false;
    };
    document.head.appendChild(script);
  }

  function renderGoogleButton() {
    if (!window.google || !window.google.accounts || !window.google.accounts.id) return;
    window.google.accounts.id.initialize({
      client_id: CONFIG.GOOGLE_CLIENT_ID,
      callback: onGoogleCredential,
      auto_select: false,
      cancel_on_tap_outside: true,
      ux_mode: 'popup'
    });
    var target = $('#google-button');
    target.innerHTML = '';
    window.google.accounts.id.renderButton(target, {
      type: 'standard',
      theme: 'outline',
      size: 'large',
      shape: 'pill',
      text: 'signin_with',
      logo_alignment: 'left',
      locale: 'ko',
      width: 260
    });
  }

  function onGoogleCredential(response) {
    if (!response || !response.credential) return;
    var error = $('#login-error');
    error.hidden = true;
    api('/api/auth/google', { method: 'POST', body: { credential: response.credential } })
      .then(function (data) {
        var saved = saveSession(data);
        state.token = saved.token;
        state.email = saved.email || data.email;
        showApp();
        boot();
      })
      .catch(function (err) {
        error.textContent = err.status === 403
          ? '허용된 계정이 아니에요. 관리자에게 ALLOWED_EMAILS 등록을 요청해 주세요.'
          : (err.message || '로그인에 실패했어요.');
        error.hidden = false;
      });
  }

  function logout(reason) {
    sessionStorage.removeItem(STORAGE.session);
    if (window.google && window.google.accounts && window.google.accounts.id) {
      try { window.google.accounts.id.disableAutoSelect(); } catch (err) { /* noop */ }
    }
    state.items = [];
    state.answers = [];
    state.hidden = {};
    state.tidy = false;
    state.undo = [];
    state.lastSync = null;
    showLogin(reason || '');
  }

  /* ── 부팅 · 폴링 ───────────────────────────────── */
  function boot() {
    loadAnswers();
    loadFeed(true);
    startTimers();
  }

  function startTimers() {
    stopTimers();
    state.deskTimer = window.setInterval(function () {
      if (document.visibilityState === 'visible') pollDeskAnswers();
    }, POLL_DESK_MS);
    state.roomTimer = window.setInterval(function () {
      if (document.visibilityState === 'visible') loadFeed(false);
    }, POLL_ROOM_MS);
  }

  function stopTimers() {
    if (state.deskTimer) { window.clearInterval(state.deskTimer); state.deskTimer = null; }
    if (state.roomTimer) { window.clearInterval(state.roomTimer); state.roomTimer = null; }
  }

  /* ── 탭 1: 비서실 지시 ─────────────────────────── */
  function setDeskStatus(text) {
    $('#desk-status').textContent = text;
  }

  function renderAnswers() {
    var host = $('#desk-answers');
    host.innerHTML = '';
    if (!state.answers.length) {
      host.appendChild(h('p', { class: 'empty', text: '아직 받은 답변이 없어요.' }));
      return;
    }
    state.answers.forEach(function (item) {
      var head = h('div', { class: 'answer__head' }, [
        h('span', { class: 'answer__who' }, [
          sourceName(item.source === 'web' ? 'agent-room' : item.source) + ' 답변',
          turnBadge(item)
        ]),
        h('span', { class: 'bubble__time', text: timeLabel(item.replied_at || item.created_at) })
      ]);
      var body = h('div', { class: 'answer__body', text: item.reply || '' });
      var q = h('p', { class: 'answer__q', text: 'Q. ' + meetingTopic(item) });
      host.appendChild(h('div', { class: 'answer' }, [head, body, q]));
    });
  }

  function upsertAnswer(item) {
    var index = state.answers.findIndex(function (existing) { return existing.id === item.id; });
    if (index >= 0) state.answers.splice(index, 1);
    state.answers.unshift(item);
    state.answers = state.answers.slice(0, ANSWER_LIMIT);
  }

  function loadAnswers() {
    return api('/api/muse-chat/replies?limit=' + ANSWER_LIMIT)
      .then(function (data) {
        state.answers = (data.items || []).slice(0, ANSWER_LIMIT);
        renderAnswers();
      })
      .catch(function (err) {
        if (err.status !== 401) setDeskStatus('답변을 불러오지 못했어요: ' + err.message);
      });
  }

  function sendDeskQuestion(event) {
    if (event) event.preventDefault();
    var input = $('#desk-input');
    var message = input.value.trim();
    if (!message) { toast('물어볼 내용을 입력해 주세요.'); input.focus(); return; }
    if (state.busy) return;

    state.busy = true;
    $('#desk-send').disabled = true;
    setDeskStatus('보내는 중…');

    api('/api/muse-chat/send', {
      method: 'POST',
      body: { message: message, source: state.deskTarget, meeting_turns: 1 }
    }).then(function (data) {
      input.value = '';
      state.pendingQuestion = {
        id: data.item.id,
        meetingId: data.item.meeting_id,
        askedAt: Date.now(),
        target: data.item.source
      };
      setDeskStatus(sourceName(data.item.source === 'web' ? 'agent-room' : data.item.source) + '에게 전달했어요 · 답변을 기다리는 중 (25초마다 확인)');
      toast('전달했어요. 답변이 오면 알려드릴게요.');
      pollDeskAnswers();
    }).catch(function (err) {
      setDeskStatus('보내지 못했어요: ' + err.message);
      toast(err.message);
    }).then(function () {
      state.busy = false;
      $('#desk-send').disabled = false;
    });
  }

  function pollDeskAnswers() {
    if (!state.token) return Promise.resolve();
    return api('/api/muse-chat/replies?only_unacked=true&limit=10')
      .then(function (data) {
        var items = data.items || [];
        if (!items.length) return null;
        var chain = Promise.resolve();
        items.forEach(function (item) {
          chain = chain.then(function () {
            upsertAnswer(item);
            return api('/api/muse-chat/ack', { method: 'POST', body: { id: item.id } })
              .catch(function () { /* ack 실패는 다음 폴링에서 재시도 */ });
          });
        });
        return chain.then(function () {
          renderAnswers();
          if (state.pendingQuestion) {
            var answered = items.some(function (item) { return item.meeting_id === state.pendingQuestion.meetingId; });
            if (answered) {
              setDeskStatus('답변이 도착했어요 · ' + timeLabel(items[0].replied_at || items[0].created_at));
            } else {
              setDeskStatus('답변을 기다리는 중… (25초마다 확인)');
            }
          }
          toast(items.length > 1 ? '답변 ' + items.length + '건이 도착했어요.' : '답변이 도착했어요.');
        });
      })
      .catch(function (err) {
        if (err.status !== 401 && err.status !== 0) setDeskStatus('확인 실패: ' + err.message);
      });
  }

  /* ── 탭 2: 에이전트 채팅방 ─────────────────────── */
  function bubble(role, name, text, meta) {
    var avatarEmoji = role === 'pickle' ? '🥒' : (role === 'muse' ? '🎼' : '🙋');
    var nameNode = h('p', { class: 'msg__name' }, [name]);
    if (meta && meta.badge) nameNode.appendChild(meta.badge);
    if (meta && meta.time) nameNode.appendChild(h('span', { class: 'bubble__time', text: meta.time }));

    var body = h('div', { class: 'bubble bubble--' + role, text: text });
    var wrapper = [body];

    if (meta && meta.hideId) {
      wrapper.push(h('div', { class: 'msg__tools' }, [
        h('button', {
          class: 'hide-btn', type: 'button', text: '숨기기',
          onclick: function () { hideItem(meta.hideId); }
        })
      ]));
    }

    var msg = h('div', { class: 'msg msg--' + role }, [
      role === 'me' ? null : h('div', { class: 'msg__avatar', text: avatarEmoji }),
      h('div', { class: 'msg__body' }, [nameNode].concat(wrapper))
    ]);
    return msg;
  }

  function relayBadge(item, pending) {
    var target = item.source === 'pickle' ? '피클 AI' : '메타 뮤즈';
    var label = '🤝 회의 ' + (item.turn_index || 1) + '/' + (item.max_turns || 1) + ' · ' + target +
      (pending ? '에게 전달 중' : ' 전달됨');
    return h('div', { class: 'relay' }, [
      h('span', { class: 'relay__badge' + (pending ? '' : ' relay__badge--done'), text: label })
    ]);
  }

  function renderRoom() {
    var host = $('#messages');
    host.innerHTML = '';

    var visible = state.items.filter(function (item) { return !state.hidden[item.id]; });
    if (!visible.length) {
      host.appendChild(h('p', { class: 'empty', text: '아직 대화가 없어요. 아래에서 지시를 보내 보세요.' }));
    } else {
      visible.forEach(function (item) {
        var pending = item.status === 'pending';
        if (Number(item.turn_index || 1) >= 2) {
          if (!state.tidy) host.appendChild(relayBadge(item, pending));
        } else {
          var badge = turnBadge(item);
          var targetLabel = item.source === 'pickle' ? '피클 AI' : '메타 뮤즈';
          host.appendChild(bubble('me', '나 → ' + targetLabel, stripMeetingHeader(item.message), {
            badge: badge,
            time: timeLabel(item.created_at),
            hideId: item.id
          }));
        }

        if (item.reply) {
          var role = item.source === 'pickle' ? 'pickle' : 'muse';
          host.appendChild(bubble(role, sourceName(item.source === 'web' ? 'agent-room' : item.source), item.reply, {
            badge: turnBadge(item),
            time: timeLabel(item.replied_at)
          }));
        }
      });
    }

    var pendingItems = state.items.filter(function (item) { return item.status === 'pending'; });
    var status = $('#room-status');
    if (pendingItems.length) {
      var head = pendingItems[0];
      var who = head.source === 'pickle' ? '피클 AI' : '메타 뮤즈';
      status.textContent = isMeeting(head)
        ? '다음 답변을 기다려요 · 회의 ' + (head.turn_index || 1) + '/' + (head.max_turns || 1) + ' · ' + who + ' 쪽'
        : '다음 답변을 기다려요 · ' + who + ' 쪽';
    } else {
      status.textContent = visible.length ? '대기 중인 답변이 없어요' : '다음 답변을 기다려요';
    }
    $('#room-sync').textContent = state.lastSync ? '마지막 동기화 ' + state.lastSync : '동기화 전';
  }

  function loadFeed(initial) {
    if (!state.token) return Promise.resolve();
    return api('/api/agent-chat/feed?limit=200')
      .then(function (data) {
        state.items = data.items || [];
        state.lastSync = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
        renderRoom();
      })
      .catch(function (err) {
        if (err.status !== 401) $('#room-sync').textContent = '동기화 실패: ' + err.message;
      });
  }

  function hideItem(id) {
    state.hidden[id] = true;
    state.undo.push({ type: 'hide', id: id });
    renderRoom();
    toast('화면에서만 숨겼어요. 되돌리기로 복구할 수 있어요.');
  }

  function tidyRoom() {
    if (state.tidy) { toast('이미 정리된 상태예요.'); return; }
    state.tidy = true;
    state.undo.push({ type: 'tidy' });
    renderRoom();
    toast('중계 배지를 접었어요 (화면에서만).');
  }

  function undoRoom() {
    var action = state.undo.pop();
    if (!action) { toast('되돌릴 작업이 없어요.'); return; }
    if (action.type === 'tidy') {
      state.tidy = false;
      toast('정리를 되돌렸어요.');
    } else if (action.type === 'hide') {
      delete state.hidden[action.id];
      toast('숨긴 메시지를 되돌렸어요.');
    }
    renderRoom();
  }

  function sendRoomMessage(event) {
    if (event) event.preventDefault();
    var input = $('#room-input');
    var message = input.value.trim();
    if (!message) { toast('보낼 내용을 입력해 주세요.'); input.focus(); return; }
    if (state.busy) return;

    var meeting = state.mode === 'meeting';
    var turns = meeting ? state.turns : 1;
    state.busy = true;
    $('#room-send').disabled = true;
    $('#room-status').textContent = '보내는 중…';

    api('/api/muse-chat/send', {
      method: 'POST',
      body: { message: message, source: 'agent-room', meeting_turns: turns }
    }).then(function (data) {
      input.value = '';
      toast(meeting ? turns + '턴 회의를 시작했어요.' : '전달했어요.');
      if (!meeting) {
        state.pendingQuestion = { id: data.item.id, meetingId: data.item.meeting_id, askedAt: Date.now() };
      }
      return loadFeed(false);
    }).catch(function (err) {
      toast(err.message);
      $('#room-status').textContent = '보내지 못했어요: ' + err.message;
    }).then(function () {
      state.busy = false;
      $('#room-send').disabled = false;
      input.focus();
    });
  }

  /* ── 입력창 상태(턴 수 · 모드) ──────────────────── */
  function updateComposer() {
    var meeting = state.mode === 'meeting';
    $('#turns-row').hidden = !meeting;

    document.querySelectorAll('.mode__btn').forEach(function (button) {
      var on = button.dataset.mode === state.mode;
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    document.querySelectorAll('.pill').forEach(function (button) {
      var on = Number(button.dataset.turns) === state.turns;
      button.classList.toggle('is-on', on);
      button.setAttribute('aria-checked', on ? 'true' : 'false');
    });

    var input = $('#room-input');
    var hint = $('#room-hint');
    if (meeting) {
      var muse = Math.ceil(state.turns / 2);
      var pickle = Math.floor(state.turns / 2);
      hint.textContent = state.turns + '턴 회의 · 뮤즈 ' + muse + '회 · 피클 ' + pickle + '회 (' + scheduleText(state.turns) + ')';
      input.placeholder = state.turns + '턴 회의 주제를 입력하세요 — 뮤즈가 먼저 발언하고 피클이 이어받습니다.';
    } else {
      hint.textContent = '뮤즈가 1회 답합니다.';
      input.placeholder = '메타 뮤즈에게 한 번만 물어봅니다…';
    }
  }

  function setMode(mode) {
    state.mode = mode === 'meeting' ? 'meeting' : 'single';
    sessionStorage.setItem(STORAGE.mode, state.mode);
    updateComposer();
  }

  function setTurns(turns) {
    var value = Number(turns);
    if ([4, 6, 8].indexOf(value) === -1) value = 4;
    state.turns = value;
    sessionStorage.setItem(STORAGE.turns, String(value));
    updateComposer();
  }

  /* ── 탭 전환 ───────────────────────────────────── */
  function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.tab').forEach(function (button) {
      var on = button.dataset.tab === tab;
      button.classList.toggle('is-active', on);
      button.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('#tab-desk').hidden = tab !== 'desk';
    $('#tab-room').hidden = tab !== 'room';
    if (tab === 'room') {
      loadFeed(false);
    } else {
      pollDeskAnswers();
    }
  }

  /* ── 이벤트 연결 ───────────────────────────────── */
  function bindEvents() {
    document.querySelectorAll('.tab').forEach(function (button) {
      button.addEventListener('click', function () { setTab(button.dataset.tab); });
    });

    document.querySelectorAll('#desk-target .chip').forEach(function (chip) {
      chip.addEventListener('click', function () {
        state.deskTarget = chip.dataset.target === 'pickle' ? 'pickle' : 'agent-room';
        document.querySelectorAll('#desk-target .chip').forEach(function (other) {
          var on = other === chip;
          other.classList.toggle('is-on', on);
          other.setAttribute('aria-checked', on ? 'true' : 'false');
        });
      });
    });

    $('#desk-form').addEventListener('submit', sendDeskQuestion);

    document.querySelectorAll('.mode__btn').forEach(function (button) {
      button.addEventListener('click', function () { setMode(button.dataset.mode); });
    });
    document.querySelectorAll('.pill').forEach(function (button) {
      button.addEventListener('click', function () { setTurns(button.dataset.turns); });
    });

    $('#room-form').addEventListener('submit', sendRoomMessage);
    $('#room-refresh').addEventListener('click', function () { loadFeed(false); toast('동기화했어요.'); });
    $('#room-tidy').addEventListener('click', tidyRoom);
    $('#room-undo').addEventListener('click', undoRoom);
    $('#logout').addEventListener('click', function () { logout('로그아웃했어요.'); });

    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible' || !state.token) return;
      if (state.tab === 'room') loadFeed(false); else pollDeskAnswers();
    });
    window.addEventListener('online', function () {
      if (state.token && state.tab === 'room') loadFeed(false);
    });

    $('#desk-input').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) sendDeskQuestion(event);
    });
    $('#room-input').addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) sendRoomMessage(event);
    });
  }

  /* ── 시작 ──────────────────────────────────────── */
  function init() {
    bindEvents();

    var savedMode = sessionStorage.getItem(STORAGE.mode);
    if (savedMode) state.mode = savedMode === 'meeting' ? 'meeting' : 'single';
    var savedTurns = Number(sessionStorage.getItem(STORAGE.turns) || 0);
    if ([4, 6, 8].indexOf(savedTurns) >= 0) state.turns = savedTurns;
    updateComposer();

    var saved = loadSession();
    if (saved && configReady()) {
      state.token = saved.token;
      state.email = saved.email;
      showApp();
      boot();
    } else {
      showLogin('');
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
