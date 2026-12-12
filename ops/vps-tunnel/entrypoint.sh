#!/bin/sh
set -eu

key=/run/secrets/id_ed25519
known_hosts=/run/secrets/known_hosts

if [ ! -r "$key" ] || [ ! -r "$known_hosts" ]; then
  echo "vps tunnel key or known_hosts mount is missing" >&2
  exit 1
fi

install -m 600 "$key" /tmp/id_ed25519

exec ssh \
  -F /dev/null \
  -N -T \
  -p 31422 \
  -i /tmp/id_ed25519 \
  -o UserKnownHostsFile="$known_hosts" \
  -o GlobalKnownHostsFile=/dev/null \
  -o StrictHostKeyChecking=yes \
  -o IdentitiesOnly=yes \
  -o BatchMode=yes \
  -o ConnectTimeout=15 \
  -o ExitOnForwardFailure=yes \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -R 127.0.0.1:18765:knowledge-ingest-server:18765 \
  convexwf@23.254.158.110
