# Test Redis server for DB Deck: the official image plus openssl, which docker/redis/start.sh uses to make a
# self-signed certificate on every start (the image doesn't include it). Test only.
FROM redis:8
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl \
 && apt-get clean \
 && find /var/lib/apt/lists -mindepth 1 -delete
