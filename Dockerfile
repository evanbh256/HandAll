FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    python3 \
    python3-venv \
    python3-pip \
    build-essential \
    ca-certificates \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package*.json ./
COPY backend/package*.json backend/
COPY frontend/package*.json frontend/

RUN npm install \
  && npm --prefix frontend install \
  && npm --prefix backend install

COPY . .

RUN npm --prefix frontend run build

RUN python3 -m venv /opt/venv \
  && /opt/venv/bin/pip install --upgrade pip \
  && /opt/venv/bin/pip install -r backend/requirements.txt

ENV PATH="/opt/venv/bin:${PATH}"
ENV NODE_ENV=production
ENV PORT=3001
ENV HANDALL_PLANNER_URL=http://127.0.0.1:8011
ENV PYTHONUNBUFFERED=1

RUN chmod +x /app/scripts/start-fly.sh

EXPOSE 3001

CMD ["/app/scripts/start-fly.sh"]
