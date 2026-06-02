#!/bin/bash
# ═══════════════════════════════════════════════════════════════════════════
# LAN Messenger — скрипт запуска
# ═══════════════════════════════════════════════════════════════════════════

set -e

cd "$(dirname "$0")"

# Выбор Python (предпочитаем 3.13 где есть пакеты)
PYTHON=""
for py in python3.13 python3; do
    if command -v "$py" &> /dev/null; then
        PYTHON="$py"
        break
    fi
done

if [ -z "$PYTHON" ]; then
    echo "❌ Python 3 не найден. Установите python3."
    exit 1
fi

echo "🐍 Используется: $PYTHON ($($PYTHON --version))"

# Установка зависимостей (если не установлены для этого Python)
if ! $PYTHON -c "import eventlet" 2>/dev/null; then
    echo "📦 Установка зависимостей..."
    $PYTHON -m pip install -r requirements.txt --quiet 2>&1
    echo "✅ Зависимости установлены"
fi

# Запуск сервера
echo "🚀 Запуск LAN Messenger..."
$PYTHON server.py
