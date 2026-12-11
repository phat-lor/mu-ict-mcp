#!/bin/sh
# Regenerates src/moodle/functions.json: the exact web-service schemas of a Moodle release, taken from Moodle's
# own definitions (external_api::external_function_info), not from documentation.
#   sh scripts/moodle-schemas/generate.sh [tag]      (default tag: v4.5.5, the release MyCourses runs)
# Needs Docker. Uses throwaway containers (Moodle HQ's PHP image + Postgres) in a temp dir and removes them after.
set -eu

TAG=${1:-v4.5.5}
HERE=$(cd "$(dirname "$0")" && pwd)
WORK=$(mktemp -d)
NET=mu-ict-schemas-$$
DB=$NET-db
PHP=$NET-php

cleanup() {
  docker rm -f "$DB" "$PHP" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

echo "Fetching Moodle $TAG"
git clone --quiet --depth 1 --branch "$TAG" https://github.com/moodle/moodle.git "$WORK/src"
mkdir "$WORK/data" && chmod 777 "$WORK/data"

docker network create "$NET" >/dev/null
docker run -d --name "$DB" --network "$NET" -e POSTGRES_USER=moodle -e POSTGRES_PASSWORD=moodle -e POSTGRES_DB=moodle postgres:16 >/dev/null
docker run -d --name "$PHP" --network "$NET" -v "$WORK/src:/var/www/html" -v "$WORK/data:/var/www/moodledata" moodlehq/moodle-php-apache:8.3 >/dev/null
until docker exec "$DB" pg_isready -U moodle >/dev/null 2>&1; do sleep 1; done

echo "Installing Moodle (a few minutes)"
docker exec -u www-data "$PHP" php /var/www/html/admin/cli/install.php --non-interactive --agree-license --lang=en \
  --wwwroot=http://localhost --dataroot=/var/www/moodledata --dbtype=pgsql --dbhost="$DB" --dbname=moodle \
  --dbuser=moodle --dbpass=moodle --fullname=SchemaGen --shortname=gen --adminuser=admin \
  --adminpass='Gen-only-1!' --adminemail=admin@example.invalid >/dev/null

echo "Dumping function schemas"
docker cp "$HERE/dump.php" "$PHP:/tmp/dump.php"
docker exec -u www-data "$PHP" php /tmp/dump.php > "$WORK/all.json"
node "$HERE/compact.ts" "$WORK/all.json" "$HERE/../../src/moodle/functions.json"
