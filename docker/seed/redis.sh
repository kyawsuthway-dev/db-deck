#!/bin/bash
# Test data for the Redis service, run once by docker/redis/start.sh on an empty volume. Database 0: keys of every
# type (values a driver easily gets wrong: binary, UTF-8, JSON text, a value over 1 MB, odd scores), namespaces for
# the tree, a hash over 10,000 fields and 2,500 small keys for SCAN paging. Database 1: two keys. Other databases are
# empty (smoke tests write only under dbdeck:smoke:* in database 9).
set -e
cli() { redis-cli -a DbDeck-redis-2026 --no-auth-warning "$@"; }
{
  for i in $(seq 1 50); do
    echo "HSET app:user:$i name \"User $i\" email user$i@example.com age $((20 + i % 50))"
  done
  for i in $(seq 1 5); do echo "SET app:session:s$i \"session $i\" EX 31536000"; done
  echo 'SET app:config "{\"theme\":\"dark\",\"limits\":{\"max\":10,\"ratio\":0.25},\"tags\":[\"a\",\"b\"]}"'
  echo 'SET bin:png "\x89PNG\r\n\x1a\n\x00\xff\xfe"'
  echo 'SET text:unicode "ŝtr 😀 မြန်မာ"'
  echo 'SET "key with spaces" "a key name with spaces"'
  echo 'SET ключ "a Cyrillic key name"'
  echo 'SET counter 42'
  echo 'SET float:pi 3.14159265358979323846'
  echo 'SET empty ""'
  echo 'SET text:quotes "O'"'"'Brien said \"hi\"\nsecond line"'
  for i in $(seq 1 25); do echo "RPUSH queue:jobs \"job $i\""; done
  echo 'SADD tags:all red green blue "with space"'
  echo 'ZADD leaderboard 1.5 alice 100 bob -inf minimum +inf maximum 0.0000001 tiny 42 "with space"'
  for i in $(seq 1 30); do echo "XADD events * type click n $i"; done
  echo 'XADD events * type "multi field" a 1 b 2 c 3'
  for i in $(seq 1 12000); do echo "HSET big:hash field$i value$i"; done
  for i in $(seq 1 2500); do echo "SET many:key:$i $i"; done
  echo 'SELECT 1'
  echo 'SET other:db:key "in database 1"'
  echo 'HSET other:db:hash a 1 b 2'
  echo 'SELECT 0'
} | cli >/dev/null
# A value over 1 MB (shortened by DB Deck), and RedisJSON when the server has it (Redis 8 does).
head -c 1572864 /dev/zero | tr '\0' 'x' | cli -x SET big:string >/dev/null
cli JSON.SET doc:1 '$' '{"name":"Widget","price":19.99,"big":9007199254740993,"tags":["x","y"],"nested":{"ok":true}}' >/dev/null 2>&1 || true
cli SET dbdeck:seeded 1 >/dev/null
echo "Redis seed done: $(cli dbsize) keys in database 0"
