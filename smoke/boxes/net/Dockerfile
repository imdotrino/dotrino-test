# La caja de red de smoke:messenger-ladder: Node + iptables (para cortar caminos) + coturn (el TURN del perfil).
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends iptables coturn iproute2 libatomic1 && rm -rf /var/lib/apt/lists/*
