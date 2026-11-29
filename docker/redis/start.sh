#!/bin/bash
# Starts the Redis test server: password for the default user, a read-only ACL user `reader`, TLS on a second port
# with a self-signed certificate made fresh on every start (nothing secret is kept in the repository), and the seed
# (docker/seed/redis.sh) the first time the volume is empty.
set -e
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,DNS:redis,IP:127.0.0.1" \
  -keyout /tmp/redis.key -out /tmp/redis.crt 2>/dev/null
chmod 644 /tmp/redis.key /tmp/redis.crt
cat > /tmp/redis.conf <<CONF
port 6379
tls-port 6380
tls-cert-file /tmp/redis.crt
tls-key-file /tmp/redis.key
tls-ca-cert-file /tmp/redis.crt
tls-auth-clients no
bind 0.0.0.0 -::*
protected-mode no
dir /data
appendonly yes
# RedisJSON, for the JSON key type (the image ships Redis 8's modules; its own config loads them, ours names this one).
loadmodule /usr/local/lib/redis/modules/rejson.so
user default on >DbDeck-redis-2026 ~* &* +@all
# Reads only (INFO is in @dangerous, so it's allowed after removing that group).
user reader on >reader ~* &* +@read +@connection -@dangerous +info
CONF
redis-server /tmp/redis.conf &
server=$!
until redis-cli -a DbDeck-redis-2026 --no-auth-warning ping >/dev/null 2>&1; do sleep 0.2; done
if [ "$(redis-cli -a DbDeck-redis-2026 --no-auth-warning exists dbdeck:seeded)" = "0" ]; then
  bash /docker/seed.sh
fi
wait "$server"
