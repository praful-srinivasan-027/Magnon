FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    ROOM_MEMORY_DB=/var/lib/agent-collab/room-memory.sqlite3

WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt \
    && useradd --system --uid 10001 --create-home appuser \
    && mkdir -p /var/lib/agent-collab \
    && chown -R appuser:appuser /app /var/lib/agent-collab

COPY --chown=appuser:appuser main.py room_memory.py ./
USER appuser
EXPOSE 8765
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:' + __import__('os').environ.get('PORT', '8765') + '/health', timeout=3)"]
CMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT:-8765} --workers 1 --proxy-headers --no-access-log --ws-max-size 65536 --ws-max-queue 8"]
