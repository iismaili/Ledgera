# Sabit sürümlü taban imajı (dependencies.md: latest yasaktır)
FROM python:3.12.9-slim-bookworm

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1

# Ayrıcalıksız çalışma kullanıcısı
RUN groupadd --system --gid 10001 ledgera \
    && useradd --system --uid 10001 --gid ledgera --no-create-home --shell /usr/sbin/nologin ledgera

WORKDIR /app

COPY requirements.txt ./
RUN pip install --no-deps -r requirements.txt || pip install -r requirements.txt

COPY pyproject.toml ./
COPY src ./src

ENV PYTHONPATH=/app/src

USER 10001:10001

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD python3 -I -c "from ledgera_worker.celery_app import healthcheck; assert healthcheck()['status'] == 'ok'"

CMD ["python3", "-I", "-m", "celery", "-A", "ledgera_worker.celery_app:create_celery_app", "worker", "--loglevel=info", "--concurrency=2"]
