/**
 * LAN Messenger — Клиентское приложение
 * WebRTC звонки +实时 сообщения через Socket.IO
 */

// ═══════════════════════════════════════════════════════════════════════════
// Глобальное состояние
// ═══════════════════════════════════════════════════════════════════════════

const STATE = {
    username: '',
    myColor: '',
    users: [],                      // онлайн пользователи
    messages: [],                   // сообщения текущего чата
    currentChat: null,              // null = общий чат, иначе username собеседника
    privateChats: {},               // { username: [messages] }
    unreadPrivate: {},              // { username: count }
    callState: 'idle',              // idle | outgoing | incoming | active
    callTarget: null,
    callType: 'video',              // 'video' | 'audio'
    callStartTime: null,
    callTimerInterval: null,
};

// ═══════════════════════════════════════════════════════════════════════════
// WebRTC
// ═══════════════════════════════════════════════════════════════════════════

let peerConnection = null;
let localStream = null;

const RTC_CONFIG = {
    iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
    ],
};

async function getLocalStream(audio = true, video = true) {
    if (localStream) {
        // Останавливаем старые треки
        localStream.getTracks().forEach(t => t.stop());
    }
    try {
        localStream = await navigator.mediaDevices.getUserMedia({
            audio: audio,
            video: video ? { width: { ideal: 1280 }, height: { ideal: 720 } } : false,
        });
        return localStream;
    } catch (err) {
        console.error('Ошибка доступа к медиа:', err);
        throw err;
    }
}

function createPeerConnection() {
    const pc = new RTCPeerConnection(RTC_CONFIG);

    pc.onicecandidate = (event) => {
        if (event.candidate) {
            socket.emit('webrtc_ice_candidate', {
                target: STATE.callTarget,
                candidate: event.candidate,
            });
        }
    };

    pc.ontrack = (event) => {
        console.log('Получен удалённый трек');
        const remoteVideo = document.getElementById('remote-video');
        if (remoteVideo.srcObject !== event.streams[0]) {
            remoteVideo.srcObject = event.streams[0];
        }
    };

    pc.onconnectionstatechange = () => {
        console.log('Connection state:', pc.connectionState);
        if (pc.connectionState === 'disconnected' || pc.connectionState === 'failed') {
            endCall();
        }
    };

    pc.oniceconnectionstatechange = () => {
        console.log('ICE connection state:', pc.iceConnectionState);
    };

    return pc;
}

// ═══════════════════════════════════════════════════════════════════════════
// Socket.IO
// ═══════════════════════════════════════════════════════════════════════════

const socket = io({
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionAttempts: Infinity,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 5000,
});

function setConnectionStatus(status, text) {
    const indicator = document.getElementById('connection-status');
    if (indicator) {
        indicator.className = 'connection-status ' + status;
        indicator.textContent = text;
        indicator.title = text;
    }
}

socket.on('connect', () => {
    console.log('Подключены к серверу, sid:', socket.id);
    setConnectionStatus('online', '🟢 Онлайн');
    document.body.classList.remove('connection-lost', 'reconnecting');
    // Если уже залогинены — переподключаемся
    if (STATE.username) {
        socket.emit('join', { username: STATE.username });
        if (STATE.currentChat) {
            switchToChat(STATE.currentChat);
        }
    }
});

socket.on('disconnect', (reason) => {
    console.log('Отключены от сервера:', reason);
    setConnectionStatus('offline', '🔴 Нет связи');
    showNotification('Соединение с сервером потеряно. Переподключение...', 'error');
});

socket.on('connect_error', (err) => {
    console.error('Ошибка подключения:', err.message);
    setConnectionStatus('offline', '🔴 Ошибка: ' + err.message);
    document.body.classList.add('connection-lost');
    showNotification('Не удалось подключиться к серверу', 'error');
});

socket.on('reconnect', (attempt) => {
    console.log('Переподключены после', attempt, 'попыток');
    setConnectionStatus('online', '🟢 Онлайн');
    document.body.classList.remove('connection-lost', 'reconnecting');
    showNotification('Соединение восстановлено', 'success');
});

socket.on('reconnect_attempt', (attempt) => {
    setConnectionStatus('reconnecting', '🟡 Переподключение... (' + attempt + ')');
    document.body.classList.add('reconnecting');
});

socket.on('error', (data) => {
    console.error('Ошибка от сервера:', data);
    const message = data && data.message ? data.message : 'Неизвестная ошибка сервера';
    showNotification(message, 'error');
});

// ─── Пользователи ──────────────────────────────────────────────────────────

socket.on('users_updated', (users) => {
    STATE.users = users;
    renderUsersList();
    updateOnlineCount();
});

socket.on('user_joined', (user) => {
    showNotification(`${user.username} присоединился`, 'info');
});

socket.on('user_left', (user) => {
    showNotification(`${user.username} вышел`, 'info');
});

// ─── Сообщения ─────────────────────────────────────────────────────────────

socket.on('history', (messages) => {
    STATE.messages = messages;
    renderMessages();
    scrollToBottom();
});

socket.on('new_message', (msg) => {
    const isPrivate = !!msg.recipient;

    if (isPrivate) {
        // Приватное сообщение
        const other = msg.sender === STATE.username ? msg.recipient : msg.sender;
        if (!STATE.privateChats[other]) {
            STATE.privateChats[other] = [];
        }
        STATE.privateChats[other].push(msg);

        // Если мы не в этом чате — увеличиваем счётчик непрочитанных
        if (STATE.currentChat !== other) {
            STATE.unreadPrivate[other] = (STATE.unreadPrivate[other] || 0) + 1;
        }

        renderPrivateChats();

        // Если мы сейчас в этом чате — показываем сообщение
        if (STATE.currentChat === other) {
            appendMessage(msg);
            scrollToBottom();
        }
    } else {
        // Общее сообщение
        if (STATE.currentChat === null) {
            appendMessage(msg);
            scrollToBottom();
        }
    }
});

socket.on('user_typing', (data) => {
    const indicator = document.getElementById('typing-indicator');
    if (data.is_typing && data.username !== STATE.username) {
        if (STATE.currentChat === null) {
            indicator.textContent = `${data.username} печатает...`;
            setTimeout(() => {
                if (indicator.textContent === `${data.username} печатает...`) {
                    indicator.textContent = '';
                }
            }, 3000);
        }
    } else {
        indicator.textContent = '';
    }
});

// ─── WebRTC Сигналинг ──────────────────────────────────────────────────────

socket.on('incoming_call', (data) => {
    if (STATE.callState !== 'idle') {
        // Уже в звонке — отклоняем
        socket.emit('call_rejected', { caller: data.from });
        return;
    }
    STATE.callState = 'incoming';
    STATE.callTarget = data.from;
    STATE.callType = data.call_type || 'video';
    document.getElementById('incoming-call-name').textContent = data.from;
    document.getElementById('incoming-call-type').textContent =
        STATE.callType === 'video' ? '📹 Видеозвонок' : '🎤 Аудиозвонок';
    showCallModal('incoming');
    playRingtone();
});

socket.on('call_accepted', async (data) => {
    hideCallStates();
    document.getElementById('call-active').classList.add('active');
    STATE.callState = 'active';
    document.getElementById('remote-video-label').textContent = data.by;
    startCallTimer();

    try {
        await getLocalStream(true, STATE.callType === 'video');
        const localVideo = document.getElementById('local-video');
        localVideo.srcObject = localStream;

        // Добавляем треки в peer connection
        localStream.getTracks().forEach(track => {
            peerConnection.addTrack(track, localStream);
        });

        // Создаём offer
        const offer = await peerConnection.createOffer();
        await peerConnection.setLocalDescription(offer);
        socket.emit('webrtc_offer', {
            target: STATE.callTarget,
            offer: offer,
        });
    } catch (err) {
        console.error('Ошибка при старте звонка:', err);
        showNotification('Ошибка доступа к камере/микрофону', 'error');
        endCall();
    }
});

socket.on('call_rejected', (data) => {
    hideCallModal();
    STATE.callState = 'idle';
    stopRingtone();
    showNotification(`${data.by} отклонил звонок`, 'info');
});

socket.on('call_ended', () => {
    endCall();
    showNotification('Собеседник завершил звонок', 'info');
});

socket.on('webrtc_offer', async (data) => {
    if (STATE.callState !== 'incoming' && STATE.callState !== 'active') return;

    try {
        await getLocalStream(true, STATE.callType === 'video');
        const localVideo = document.getElementById('local-video');
        localVideo.srcObject = localStream;

        peerConnection = createPeerConnection();
        localStream.getTracks().forEach(track => {
            peerConnection.addTrack(track, localStream);
        });

        await peerConnection.setRemoteDescription(new RTCSessionDescription(data.offer));
        const answer = await peerConnection.createAnswer();
        await peerConnection.setLocalDescription(answer);

        socket.emit('webrtc_answer', {
            target: data.from,
            answer: answer,
        });
    } catch (err) {
        console.error('Ошибка обработки offer:', err);
        endCall();
    }
});

socket.on('webrtc_answer', async (data) => {
    if (!peerConnection) return;
    try {
        await peerConnection.setRemoteDescription(new RTCSessionDescription(data.answer));
    } catch (err) {
        console.error('Ошибка обработки answer:', err);
    }
});

socket.on('webrtc_ice_candidate', async (data) => {
    if (!peerConnection) return;
    try {
        await peerConnection.addIceCandidate(new RTCIceCandidate(data.candidate));
    } catch (err) {
        console.error('Ошибка добавления ICE candidate:', err);
    }
});

// ═══════════════════════════════════════════════════════════════════════════
// UI — Логин
// ═══════════════════════════════════════════════════════════════════════════

document.getElementById('login-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('username-input');
    const username = input.value.trim();
    if (!username) return;

    // Валидация имени: запрещаем спецсимволы &<>"'/\ и имя "Сервер"
    if (/[&<>"'\/\\]/.test(username)) {
        showNotification('Имя содержит недопустимые символы', 'error');
        return;
    }
    if (/[^a-zA-Zа-яА-ЯёЁ0-9 _\-]/.test(username)) {
        showNotification('Имя может содержать только буквы, цифры, пробел, дефис и подчёркивание', 'error');
        return;
    }
    if (username.toLowerCase() === 'сервер') {
        showNotification('Это имя зарезервировано', 'error');
        return;
    }

    STATE.username = username;
    STATE.myColor = getColorForUser(username);

    document.getElementById('my-username').textContent = username;
    document.getElementById('my-avatar-color').style.backgroundColor = STATE.myColor;

    socket.emit('join', { username });

    switchScreen('main-screen');
    document.getElementById('message-input').focus();
});

// Enter на логине
document.getElementById('username-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        document.getElementById('login-form').dispatchEvent(new Event('submit'));
    }
});

// ═══════════════════════════════════════════════════════════════════════════
// UI — Сообщения
// ═══════════════════════════════════════════════════════════════════════════

document.getElementById('message-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('message-input');
    const content = input.value.trim();
    if (!content) return;

    if (STATE.currentChat) {
        // Приватное сообщение
        socket.emit('send_message', {
            content: content,
            recipient: STATE.currentChat,
            type: 'text',
        });
        // Локально добавляем
        const msg = {
            id: Date.now(),
            type: 'text',
            sender: STATE.username,
            recipient: STATE.currentChat,
            content: content,
            timestamp: Date.now() / 1000,
            time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        };
        if (!STATE.privateChats[STATE.currentChat]) {
            STATE.privateChats[STATE.currentChat] = [];
        }
        STATE.privateChats[STATE.currentChat].push(msg);
        appendMessage(msg);
    } else {
        // Общее сообщение
        socket.emit('send_message', {
            content: content,
            recipient: null,
            type: 'text',
        });
    }

    input.value = '';
    scrollToBottom();
});

// Индикатор печати
let typingTimeout = null;
document.getElementById('message-input').addEventListener('input', () => {
    socket.emit('typing', { is_typing: true });
    clearTimeout(typingTimeout);
    typingTimeout = setTimeout(() => {
        socket.emit('typing', { is_typing: false });
    }, 2000);
});

// ═══════════════════════════════════════════════════════════════════════════
// UI — Табы сайдбара
// ═══════════════════════════════════════════════════════════════════════════

document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');

        document.querySelectorAll('.tab-content').forEach(c => c.classList.remove('active'));
        const tabId = 'tab-' + btn.dataset.tab;
        document.getElementById(tabId).classList.add('active');
    });
});

// Переключение на общий чат
document.querySelector('.sidebar-section').addEventListener('click', () => {
    switchToChat(null);
});

// ═══════════════════════════════════════════════════════════════════════════
// UI — Звонки
// ═══════════════════════════════════════════════════════════════════════════

document.getElementById('btn-start-call').addEventListener('click', () => {
    if (!STATE.callTarget) return;
    STATE.callState = 'outgoing';
    socket.emit('call_user', {
        target: STATE.callTarget,
        call_type: STATE.callType,
    });
    // Ждём ответа...
    showNotification(`Звоним ${STATE.callTarget}...`, 'info');
});

document.getElementById('btn-cancel-outgoing').addEventListener('click', () => {
    socket.emit('call_ended', { target: STATE.callTarget });
    hideCallModal();
    STATE.callState = 'idle';
    STATE.callTarget = null;
});

document.getElementById('btn-accept-call').addEventListener('click', async () => {
    hideCallStates();
    document.getElementById('call-active').classList.add('active');
    STATE.callState = 'active';
    document.getElementById('remote-video-label').textContent = STATE.callTarget;
    startCallTimer();

    try {
        await getLocalStream(true, STATE.callType === 'video');
        document.getElementById('local-video').srcObject = localStream;

        peerConnection = createPeerConnection();
        localStream.getTracks().forEach(track => {
            peerConnection.addTrack(track, localStream);
        });

        socket.emit('call_accepted', { caller: STATE.callTarget });
    } catch (err) {
        console.error('Ошибка:', err);
        showNotification('Ошибка доступа к камере/микрофону', 'error');
        socket.emit('call_rejected', { caller: STATE.callTarget });
        endCall();
    }
});

document.getElementById('btn-reject-call').addEventListener('click', () => {
    socket.emit('call_rejected', { caller: STATE.callTarget });
    hideCallModal();
    STATE.callState = 'idle';
    STATE.callTarget = null;
    stopRingtone();
});

document.getElementById('btn-end-call').addEventListener('click', () => {
    socket.emit('call_ended', { target: STATE.callTarget });
    endCall();
});

document.getElementById('btn-toggle-mic').addEventListener('click', function () {
    if (!localStream) return;
    const audioTrack = localStream.getAudioTracks()[0];
    if (audioTrack) {
        audioTrack.enabled = !audioTrack.enabled;
        this.classList.toggle('muted', !audioTrack.enabled);
        this.textContent = audioTrack.enabled ? '🎤' : '🔇';
    }
});

document.getElementById('btn-toggle-cam').addEventListener('click', function () {
    if (!localStream) return;
    const videoTrack = localStream.getVideoTracks()[0];
    if (videoTrack) {
        videoTrack.enabled = !videoTrack.enabled;
        this.classList.toggle('cam-off', !videoTrack.enabled);
        this.textContent = videoTrack.enabled ? '📹' : '📷';
    }
});

// Кнопки типа звонка
document.querySelectorAll('.call-type-btn').forEach(btn => {
    btn.addEventListener('click', () => {
        document.querySelectorAll('.call-type-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        STATE.callType = btn.dataset.type;
    });
});

// Кнопка выхода
document.getElementById('btn-logout').addEventListener('click', () => {
    if (STATE.callState === 'active') {
        endCall();
    }
    socket.disconnect();
    STATE.username = '';
    STATE.users = [];
    STATE.messages = [];
    STATE.currentChat = null;
    STATE.privateChats = {};
    STATE.unreadPrivate = {};
    switchScreen('login-screen');
    // Переподключаемся
    setTimeout(() => socket.connect(), 300);
});

// ═══════════════════════════════════════════════════════════════════════════
// Рендеринг
// ═══════════════════════════════════════════════════════════════════════════

function renderMessages() {
    const list = document.getElementById('messages-list');
    list.innerHTML = '';
    const msgs = STATE.currentChat
        ? (STATE.privateChats[STATE.currentChat] || [])
        : STATE.messages;
    msgs.forEach(msg => appendMessage(msg, false));
}

function appendMessage(msg, animate = true) {
    const list = document.getElementById('messages-list');
    const div = document.createElement('div');
    div.className = 'message';

    if (msg.type === 'system') {
        div.classList.add('system');
        div.innerHTML = `<div class="message-bubble">${escapeHtml(msg.content)}</div>`;
    } else {
        const isOwn = msg.sender === STATE.username;
        div.classList.add(isOwn ? 'own' : 'other');

        let html = '';
        if (!isOwn && STATE.currentChat === null) {
            html += `<div class="message-sender" style="color:${getColorForUser(msg.sender)}">${escapeHtml(msg.sender)}</div>`;
        }
        html += `<div class="message-bubble">${escapeHtml(msg.content)}</div>`;
        html += `<div class="message-time">${msg.time || formatTime(msg.timestamp)}</div>`;
        div.innerHTML = html;
    }

    if (!animate) {
        div.style.animation = 'none';
    }
    list.appendChild(div);
}

function renderUsersList() {
    const container = document.getElementById('users-list');
    const otherUsers = STATE.users.filter(u => u.username !== STATE.username);

    if (otherUsers.length === 0) {
        container.innerHTML = '<p class="empty-state">Нет пользователей в сети</p>';
        return;
    }

    container.innerHTML = otherUsers.map(u => `
        <div class="user-item">
            <div class="user-avatar-dot" style="background-color:${u.color}"></div>
            <div class="user-item-info">
                <div class="user-item-name">${escapeHtml(u.username)}</div>
                <div class="user-item-status">🟢 В сети</div>
            </div>
            <div class="user-item-actions">
                <button class="btn-chat-user" onclick="switchToChat('${escapeAttr(u.username)}')" title="Личный чат">💬</button>
                <button class="btn-call-user" onclick="startCall('${escapeAttr(u.username)}')" title="Позвонить">📞</button>
            </div>
        </div>
    `).join('');
}

function renderPrivateChats() {
    const container = document.getElementById('private-chat-list');
    const chats = Object.keys(STATE.privateChats);

    if (chats.length === 0) {
        container.innerHTML = '<p class="empty-state">Нет личных чатов</p>';
        return;
    }

    container.innerHTML = chats.map(username => {
        const unread = STATE.unreadPrivate[username] || 0;
        const badge = unread > 0 ? `<span class="unread-badge">${unread}</span>` : '';
        const isOnline = STATE.users.some(u => u.username === username);
        return `
            <div class="private-chat-item ${STATE.currentChat === username ? 'active' : ''}"
                 onclick="switchToChat('${escapeAttr(username)}')">
                <span class="user-dot ${isOnline ? 'online' : ''}"
                      style="background-color:${getColorForUser(username)}"></span>
                <span class="chat-name">${escapeHtml(username)}</span>
                ${badge}
            </div>
        `;
    }).join('');
}

function updateOnlineCount() {
    document.getElementById('online-count').textContent =
        `(${STATE.users.length})`;
}

// ═══════════════════════════════════════════════════════════════════════════
// Навигация
// ═══════════════════════════════════════════════════════════════════════════

function switchToChat(username) {
    STATE.currentChat = username;

    // Сбрасываем непрочитанные
    if (username) {
        STATE.unreadPrivate[username] = 0;
    }

    // Обновляем заголовок
    const title = document.getElementById('chat-title');
    const subtitle = document.getElementById('chat-subtitle');
    const chatIcon = document.querySelector('.chat-icon');

    if (username) {
        title.textContent = username;
        subtitle.textContent = 'Личный чат';
        chatIcon.textContent = '👤';
    } else {
        title.textContent = 'Общий чат';
        subtitle.textContent = 'Сообщения видны всем в сети';
        chatIcon.textContent = '💬';
    }

    // Подсвечиваем общий чат
    const section = document.querySelector('.sidebar-section');
    section.classList.toggle('active', username === null);

    renderMessages();
    renderPrivateChats();
    scrollToBottom();
    document.getElementById('message-input').focus();
}

function startCall(username) {
    if (STATE.callState !== 'idle') {
        showNotification('Вы уже в звонке', 'error');
        return;
    }
    STATE.callState = 'outgoing';
    STATE.callTarget = username;
    document.getElementById('outgoing-call-name').textContent = username;
    showCallModal('outgoing');
}

function endCall() {
    stopCallTimer();

    if (peerConnection) {
        peerConnection.close();
        peerConnection = null;
    }

    if (localStream) {
        localStream.getTracks().forEach(t => t.stop());
        localStream = null;
    }

    document.getElementById('local-video').srcObject = null;
    document.getElementById('remote-video').srcObject = null;

    hideCallModal();
    STATE.callState = 'idle';
    STATE.callTarget = null;
    stopRingtone();

    // Сброс кнопок
    const micBtn = document.getElementById('btn-toggle-mic');
    micBtn.classList.remove('muted');
    micBtn.textContent = '🎤';
    const camBtn = document.getElementById('btn-toggle-cam');
    camBtn.classList.remove('cam-off');
    camBtn.textContent = '📹';
}

// ═══════════════════════════════════════════════════════════════════════════
// Вспомогательные функции
// ═══════════════════════════════════════════════════════════════════════════

function switchScreen(screenId) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById(screenId).classList.add('active');
}

function showCallModal(state) {
    hideCallStates();
    document.getElementById('call-modal').classList.add('active');
    document.getElementById(`call-${state}`).classList.add('active');
}

function hideCallStates() {
    document.querySelectorAll('.call-state').forEach(s => s.classList.remove('active'));
}

function hideCallModal() {
    document.getElementById('call-modal').classList.remove('active');
    hideCallStates();
}

function scrollToBottom() {
    requestAnimationFrame(() => {
        const anchor = document.getElementById('scroll-anchor');
        if (anchor) anchor.scrollIntoView({ behavior: 'smooth' });
    });
}

function startCallTimer() {
    STATE.callStartTime = Date.now();
    const timerEl = document.getElementById('call-timer');
    STATE.callTimerInterval = setInterval(() => {
        const elapsed = Math.floor((Date.now() - STATE.callStartTime) / 1000);
        const min = String(Math.floor(elapsed / 60)).padStart(2, '0');
        const sec = String(elapsed % 60).padStart(2, '0');
        timerEl.textContent = `${min}:${sec}`;
    }, 1000);
}

function stopCallTimer() {
    if (STATE.callTimerInterval) {
        clearInterval(STATE.callTimerInterval);
        STATE.callTimerInterval = null;
    }
    document.getElementById('call-timer').textContent = '00:00';
}

function getColorForUser(username) {
    const colors = ['#e74c3c', '#3498db', '#2ecc71', '#f39c12', '#9b59b6',
                    '#1abc9c', '#e67e22', '#2980b9', '#c0392b', '#27ae60'];
    let hash = 0;
    for (let i = 0; i < username.length; i++) {
        hash = ((hash << 5) - hash) + username.charCodeAt(i);
        hash |= 0;
    }
    return colors[Math.abs(hash) % colors.length];
}

function formatTime(ts) {
    if (!ts) return '';
    return new Date(ts * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

function escapeAttr(str) {
    return str.replace(/&/g, '&amp;').replace(/'/g, "\\'").replace(/"/g, '&quot;');
}

function showNotification(message, type = 'info') {
    const container = document.getElementById('notifications-container');
    const notif = document.createElement('div');
    notif.className = `notification ${type}`;
    notif.textContent = message;
    container.appendChild(notif);

    setTimeout(() => {
        notif.style.opacity = '0';
        notif.style.transition = 'opacity 0.3s';
        setTimeout(() => notif.remove(), 300);
    }, 4000);
}

// ─── Звук звонка (простой генератор) ─────────────────────────────────────

let ringtoneCtx = null;
let ringtoneInterval = null;

function playRingtone() {
    try {
        ringtoneCtx = new (window.AudioContext || window.webkitAudioContext)();
        const playBeep = () => {
            if (!ringtoneCtx) return;
            const osc = ringtoneCtx.createOscillator();
            const gain = ringtoneCtx.createGain();
            osc.connect(gain);
            gain.connect(ringtoneCtx.destination);
            osc.type = 'sine';
            osc.frequency.setValueAtTime(800, ringtoneCtx.currentTime);
            gain.gain.setValueAtTime(0.3, ringtoneCtx.currentTime);
            gain.gain.exponentialRampToValueAtTime(0.01, ringtoneCtx.currentTime + 0.3);
            osc.start(ringtoneCtx.currentTime);
            osc.stop(ringtoneCtx.currentTime + 0.3);
        };
        playBeep();
        ringtoneInterval = setInterval(playBeep, 1000);
    } catch (e) {
        // Автовоспроизведение может быть заблокировано
    }
}

function stopRingtone() {
    if (ringtoneInterval) {
        clearInterval(ringtoneInterval);
        ringtoneInterval = null;
    }
    if (ringtoneCtx) {
        ringtoneCtx.close().catch(() => {});
        ringtoneCtx = null;
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// Очистка при уходе со страницы
// ═══════════════════════════════════════════════════════════════════════════

window.addEventListener('beforeunload', () => {
    if (peerConnection) {
        peerConnection.close();
        peerConnection = null;
    }
    if (localStream) {
        localStream.getTracks().forEach(t => t.stop());
        localStream = null;
    }
    if (STATE.callState !== 'idle' && STATE.callTarget) {
        socket.emit('call_ended', { target: STATE.callTarget });
    }
});

// ═══════════════════════════════════════════════════════════════════════════
// Инициализация
// ═══════════════════════════════════════════════════════════════════════════

console.log('🚀 LAN Messenger client ready');
