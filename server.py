#!/usr/bin/env python3
"""
LAN Messenger Server
====================
Полноценный мессенджер для локальной сети с текстовыми сообщениями,
голосовыми и видео-звонками через WebRTC.

Запуск:
    python3 server.py
    или
    ./start.sh

Открыть в браузере: http://<ваш-ip>:5000
"""

import os
import sys
import sqlite3
import json
import time
import logging
from datetime import datetime
from threading import Lock
import re

from flask import Flask, request, jsonify, send_from_directory
from flask_socketio import SocketIO, emit

# ─── Настройки ────────────────────────────────────────────────────────────────

HOST = "0.0.0.0"
PORT = 5000
DB_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "messenger.db")

# ─── Логирование ─────────────────────────────────────────────────────────────

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
log = logging.getLogger("messenger")

# ─── Flask + SocketIO ───────────────────────────────────────────────────────

app = Flask(__name__)
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY", os.urandom(24).hex())
socketio = SocketIO(
    app,
    cors_allowed_origins=[],
    async_mode="threading",
    ping_timeout=60,
    ping_interval=25,
    logger=False,
    engineio_logger=False,
)

# ─── База данных ────────────────────────────────────────────────────────────

db_lock = Lock()


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


def init_db():
    conn = get_db()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS messages (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            msg_type    TEXT    NOT NULL DEFAULT 'text',
            sender      TEXT    NOT NULL,
            recipient   TEXT,
            content     TEXT    NOT NULL,
            timestamp   REAL    NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages(timestamp);
        CREATE INDEX IF NOT EXISTS idx_messages_recipient ON messages(recipient);
    """)
    conn.commit()
    conn.close()
    log.info("База данных инициализирована")


def save_message(msg_type: str, sender: str, recipient: str | None, content: str) -> dict:
    ts = time.time()
    with db_lock:
        conn = get_db()
        cur = conn.execute(
            "INSERT INTO messages (msg_type, sender, recipient, content, timestamp) VALUES (?,?,?,?,?)",
            (msg_type, sender, recipient, content, ts),
        )
        msg_id = cur.lastrowid
        conn.commit()
        conn.close()
    return {
        "id": msg_id,
        "type": msg_type,
        "sender": sender,
        "recipient": recipient,
        "content": content,
        "timestamp": ts,
        "time": datetime.fromtimestamp(ts).strftime("%H:%M"),
    }


def get_messages(limit: int = 200, before: float | None = None, username: str | None = None) -> list:
    with db_lock:
        conn = get_db()
        if before:
            if username:
                rows = conn.execute(
                    "SELECT * FROM messages WHERE timestamp < ? AND (recipient IS NULL OR recipient = ?) ORDER BY timestamp DESC LIMIT ?",
                    (before, username, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM messages WHERE timestamp < ? AND recipient IS NULL ORDER BY timestamp DESC LIMIT ?",
                    (before, limit),
                ).fetchall()
        else:
            if username:
                rows = conn.execute(
                    "SELECT * FROM messages WHERE (recipient IS NULL OR recipient = ?) ORDER BY timestamp DESC LIMIT ?",
                    (username, limit),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM messages WHERE recipient IS NULL ORDER BY timestamp DESC LIMIT ?",
                    (limit,),
                ).fetchall()
        conn.close()
    messages = []
    for r in reversed(rows):
        messages.append({
            "id": r["id"],
            "type": r["msg_type"],
            "sender": r["sender"],
            "recipient": r["recipient"],
            "content": r["content"],
            "timestamp": r["timestamp"],
            "time": datetime.fromtimestamp(r["timestamp"]).strftime("%H:%M"),
        })
    return messages


# ─── Состояние пользователей ────────────────────────────────────────────────

users: dict[str, dict] = {}  # sid -> {username, color, online_since}
users_lock = Lock()
rate_limit: dict[str, list] = {}  # sid -> [timestamps]
rate_limit_lock = Lock()


def get_online_users() -> list:
    with users_lock:
        return [
            {"username": u["username"], "color": u["color"], "online_since": u["online_since"]}
            for u in users.values()
        ]


# ─── Маршруты Flask ─────────────────────────────────────────────────────────

@app.route("/")
def index():
    return send_from_directory("static", "index.html")


@app.route("/static/<path:path>")
def static_files(path):
    return send_from_directory("static", path)


@app.route("/api/users")
def api_users():
    return jsonify(get_online_users())


@app.route("/api/messages")
def api_messages():
    before = request.args.get("before", type=float)
    limit = request.args.get("limit", 200, type=int)
    return jsonify(get_messages(limit=limit, before=before))


@app.route("/health")
def health():
    return jsonify({"status": "ok", "users": len(users)})


@app.after_request
def add_security_headers(response):
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self' 'unsafe-inline'; "
        "style-src 'self' 'unsafe-inline'; media-src 'self' blob:; "
        "connect-src 'self' ws: wss:"
    )
    return response


# ─── Socket.IO — обработчики ────────────────────────────────────────────────

@socketio.on("connect")
def on_connect():
    log.info(f"Новое подключение: {request.sid}")


@socketio.on("disconnect")
def on_disconnect():
    with users_lock:
        user = users.pop(request.sid, None)
    if user:
        log.info(f"Пользователь вышел: {user['username']}")
        socketio.emit("user_left", {"username": user["username"]})
        socketio.emit("users_updated", get_online_users())
        msg = save_message("system", "Сервер", None, f"{user['username']} вышел из сети")
        msg["time"] = datetime.fromtimestamp(msg["timestamp"]).strftime("%H:%M")
        socketio.emit("new_message", msg)
    else:
        log.info(f"Неизвестный пользователь отключился: {request.sid}")


@socketio.on("join")
def on_join(data: dict):
    username = (data.get("username") or "").strip()
    if (not re.match(r'^[A-Za-zА-Яа-я0-9 _-]+$', username)
            or len(username) > 30
            or username == "Сервер"):
        emit("error", {"message": "Недопустимое имя пользователя. Разрешены буквы, цифры, пробел, дефис, подчёркивание. Максимум 30 символов."})
        return
    if not username:
        username = "Аноним"

    colors = ["#e74c3c", "#3498db", "#2ecc71", "#f39c12", "#9b59b6",
              "#1abc9c", "#e67e22", "#2980b9", "#c0392b", "#27ae60"]
    color = colors[hash(username) % len(colors)]

    with users_lock:
        users[request.sid] = {
            "username": username,
            "color": color,
            "online_since": time.time(),
        }

    log.info(f"Пользователь вошёл: {username} (sid={request.sid})")

    socketio.emit("user_joined", {"username": username, "color": color})
    socketio.emit("users_updated", get_online_users())

    msg = save_message("system", "Сервер", None, f"{username} вошёл в сеть")
    msg["time"] = datetime.fromtimestamp(msg["timestamp"]).strftime("%H:%M")
    socketio.emit("new_message", msg)

    emit("history", get_messages(limit=100, username=username))
    emit("users_updated", get_online_users())


@socketio.on("send_message")
def on_send_message(data: dict):
    sender_sid = request.sid
    with users_lock:
        user = users.get(sender_sid)
    if not user:
        return

    # Rate limiting: 10 messages per 5 seconds
    now = time.time()
    with rate_limit_lock:
        timestamps = rate_limit.get(sender_sid, [])
        timestamps = [t for t in timestamps if now - t < 5]
        if len(timestamps) >= 10:
            emit("error", {"message": "Слишком много запросов"})
            return
        timestamps.append(now)
        rate_limit[sender_sid] = timestamps

    content = (data.get("content") or "").strip()
    if not content:
        emit("error", {"message": "Сообщение не может быть пустым"})
        return
    if len(content) > 5000:
        emit("error", {"message": "Сообщение не может быть длиннее 5000 символов"})
        return

    recipient = data.get("recipient")
    msg_type = data.get("type", "text")

    msg = save_message(msg_type, user["username"], recipient, content)
    msg["time"] = datetime.fromtimestamp(msg["timestamp"]).strftime("%H:%M")

    if recipient:
        with users_lock:
            recipient_sid = None
            for sid, u in users.items():
                if u["username"] == recipient:
                    recipient_sid = sid
                    break
        if recipient_sid:
            socketio.emit("new_message", msg, room=recipient_sid)
        socketio.emit("new_message", msg, room=sender_sid)
    else:
        socketio.emit("new_message", msg)


@socketio.on("typing")
def on_typing(data: dict):
    with users_lock:
        user = users.get(request.sid)
    if not user:
        return

    # Rate limiting: 5 typing events per 3 seconds
    now = time.time()
    with rate_limit_lock:
        timestamps = rate_limit.get(request.sid, [])
        timestamps = [t for t in timestamps if now - t < 3]
        if len(timestamps) >= 5:
            emit("error", {"message": "Слишком много запросов"})
            return
        timestamps.append(now)
        rate_limit[request.sid] = timestamps

    socketio.emit("user_typing", {
        "username": user["username"],
        "is_typing": data.get("is_typing", False),
    })


# ─── WebRTC Сигналинг ──────────────────────────────────────────────────────

def _find_sid(username: str) -> str | None:
    with users_lock:
        for sid, u in users.items():
            if u["username"] == username:
                return sid
    return None


@socketio.on("call_user")
def on_call_user(data: dict):
    target = data.get("target")
    caller = users.get(request.sid)

    if not caller:
        return

    # Rate limiting: 10 calls per 10 seconds
    now = time.time()
    with rate_limit_lock:
        timestamps = rate_limit.get(request.sid, [])
        timestamps = [t for t in timestamps if now - t < 10]
        if len(timestamps) >= 10:
            emit("error", {"message": "Слишком много запросов"})
            return
        timestamps.append(now)
        rate_limit[request.sid] = timestamps

    target_sid = _find_sid(target)
    if not target_sid:
        emit("call_error", {"error": "Пользователь не в сети"})
        return

    log.info(f"Звонок: {caller['username']} -> {target}")
    emit("incoming_call", {
        "from": caller["username"],
        "caller_color": caller["color"],
        "call_type": data.get("call_type", "video"),
    }, room=target_sid)


@socketio.on("call_accepted")
def on_call_accepted(data: dict):
    caller_name = data.get("caller")
    callee = users.get(request.sid)
    caller_sid = _find_sid(caller_name)

    if not callee or not caller_sid:
        return

    log.info(f"Звонок принят: {callee['username']} <- {caller_name}")
    emit("call_accepted", {"by": callee["username"]}, room=caller_sid)


@socketio.on("call_rejected")
def on_call_rejected(data: dict):
    caller_name = data.get("caller")
    callee = users.get(request.sid)
    caller_sid = _find_sid(caller_name)
    if caller_sid:
        emit("call_rejected", {"by": callee["username"] if callee else "Неизвестный"}, room=caller_sid)


@socketio.on("call_ended")
def on_call_ended(data: dict):
    target = data.get("target")
    target_sid = _find_sid(target)
    if target_sid:
        emit("call_ended", {}, room=target_sid)


@socketio.on("webrtc_offer")
def on_webrtc_offer(data: dict):
    target = data.get("target")
    caller = users.get(request.sid)
    target_sid = _find_sid(target)
    if not target_sid:
        return
    emit("webrtc_offer", {
        "offer": data["offer"],
        "from": caller["username"] if caller else "Неизвестный",
    }, room=target_sid)


@socketio.on("webrtc_answer")
def on_webrtc_answer(data: dict):
    target = data.get("target")
    callee = users.get(request.sid)
    target_sid = _find_sid(target)
    if target_sid:
        emit("webrtc_answer", {
            "answer": data["answer"],
            "from": callee["username"] if callee else "Неизвестный",
        }, room=target_sid)


@socketio.on("webrtc_ice_candidate")
def on_webrtc_ice_candidate(data: dict):
    target = data.get("target")
    target_sid = _find_sid(target)
    if target_sid:
        emit("webrtc_ice_candidate", {
            "candidate": data["candidate"],
            "from": users.get(request.sid, {}).get("username", "?"),
        }, room=target_sid)


# ─── Запуск ─────────────────────────────────────────────────────────────────

def get_local_ip() -> str:
    import socket as sock
    try:
        s = sock.socket(sock.AF_INET, sock.SOCK_DGRAM)
        s.settimeout(0)
        s.connect(("10.254.254.254", 1))
        ip = s.getsockname()[0]
        s.close()
        return ip
    except Exception as e:
        log.warning(f"Не удалось определить локальный IP: {e}")
        return "127.0.0.1"


def main():
    init_db()

    local_ip = get_local_ip()

    print()
    print("=" * 62)
    print("  📡  LAN Messenger — локальный мессенджер")
    print("=" * 62)
    print()
    print(f"  Сервер запущен на:  http://{local_ip}:{PORT}")
    print(f"  Локально:           http://127.0.0.1:{PORT}")
    print()
    print("  Для подключения с других устройств откройте в браузере:")
    print(f"  👉  http://{local_ip}:{PORT}")
    print()
    print("  Все устройства должны быть в одной локальной сети.")
    print("  Убедитесь, что порт 5000 открыт в файрволе.")
    print()
    print("  Нажмите Ctrl+C для остановки.")
    print("=" * 62)
    print()

    try:
        socketio.run(app, host=HOST, port=PORT, debug=False, allow_unsafe_werkzeug=True)
    except KeyboardInterrupt:
        print("\nСервер остановлен.")
        sys.exit(0)


if __name__ == "__main__":
    main()
