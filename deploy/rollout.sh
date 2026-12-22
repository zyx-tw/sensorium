#!/bin/sh
# Moves the stack in the current directory to the images and settings in .env.
# With the `front` profile the new ingest container starts beside the old one, and the old
# one stops only once the new one is healthy, so no export is refused. A new container that
# never gets healthy is removed and the old one keeps running.
set -eu

if docker compose config --services | grep -qx front; then
  docker compose up -d front
  old=$(docker compose ps -q ingest)
  if [ -n "$old" ]; then
    # Both versions write for a moment, so a migration must not break the version before it.
    docker compose run --rm -T migrate </dev/null
    count=$(echo "$old" | wc -l)
    if ! docker compose up -d --wait --no-deps --no-recreate --scale "ingest=$((count + 1))" ingest; then
      echo "rollout: the new ingest did not get healthy, keeping the old one" >&2
      for id in $(docker compose ps -aq ingest); do
        echo "$old" | grep -qx "$id" || docker rm -f "$id" >/dev/null
      done
      exit 1
    fi
    # Container ids, one a line.
    # shellcheck disable=SC2086
    docker stop $old >/dev/null
    # shellcheck disable=SC2086
    docker rm $old >/dev/null
  fi
fi
docker compose up -d --wait ingest mcp retention
