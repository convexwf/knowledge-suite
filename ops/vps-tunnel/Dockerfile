FROM node:24-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends openssh-client ca-certificates \
  && rm -rf /var/lib/apt/lists/*

COPY entrypoint.sh /usr/local/bin/knowledge-vps-tunnel
RUN chmod 0755 /usr/local/bin/knowledge-vps-tunnel

ENTRYPOINT ["/usr/local/bin/knowledge-vps-tunnel"]
