#!/bin/bash
# Starts the MongoDB test server as a one-member replica set (rs0) with sign-in and TLS on offer.
# A replica set with sign-in needs a key file, and the TLS tests need a certificate: both are made fresh in the
# container on every start (nothing secret is kept in the repository). The image's own entrypoint then runs the seed
# (docker/seed/mongo.js) on a new volume, without --replSet, and the health check starts the replica set.
set -e
# A restarted (not recreated) container still has the last start's files, the key file read-only.
rm -f /tmp/mongo-keyfile /tmp/mongo.key /tmp/mongo.crt /tmp/mongo.pem
openssl rand -base64 756 > /tmp/mongo-keyfile
openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj "/CN=localhost" \
  -addext "subjectAltName=DNS:localhost,DNS:mongo,IP:127.0.0.1" \
  -keyout /tmp/mongo.key -out /tmp/mongo.crt 2>/dev/null
cat /tmp/mongo.key /tmp/mongo.crt > /tmp/mongo.pem
chown mongodb:mongodb /tmp/mongo-keyfile /tmp/mongo.pem /tmp/mongo.crt
chmod 400 /tmp/mongo-keyfile /tmp/mongo.pem
# preferTLS: clients may connect with or without TLS, so both can be tested against one server.
exec docker-entrypoint.sh mongod --replSet rs0 --bind_ip_all --keyFile /tmp/mongo-keyfile \
  --tlsMode preferTLS --tlsCertificateKeyFile /tmp/mongo.pem --tlsCAFile /tmp/mongo.crt --tlsAllowConnectionsWithoutCertificates
