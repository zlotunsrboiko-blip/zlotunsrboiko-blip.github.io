FROM python:3.13-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server.py render.py overlay.py ./
USER nobody
EXPOSE 8080
CMD ["python", "-B", "server.py"]
