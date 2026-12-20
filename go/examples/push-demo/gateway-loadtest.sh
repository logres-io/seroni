#!/bin/sh
# Starts and stops the processes of the push load test through the platform's gateway: the whole
# chain a service's push takes (push contract section 18).
#
#   service (./service) --PUSH row--> its own PostgreSQL (./pgdb) <--claims-- outbox poller
#   (`logres outbox`) --POST /api/push/batch--> push gateway (the platform's dev binary, `logres
#   start`, on a PostgreSQL of its own, a second ./pgdb) --server-sent events--> ./loadgen
#
# Every process is recorded by PID in $PUSHLOAD_DIR, and only those PIDs are ever signalled. The
# platform runs with HOME, its ports and its key files under $PUSHLOAD_DIR and its database in a
# process of its own, so it never meets a dev platform on the default ports (8080, 15432), and
# killing the gateway leaves its database running, as in a deployment.
#
#   gateway-loadtest.sh build            build the platform dev binary (from $PLATFORM_DIR), service, pgdb, loadgen
#   gateway-loadtest.sh start            start everything: both PostgreSQL servers, the platform, the application and
#                                        its service account (`logres init`), `service sync`, the service, the poller
#   gateway-loadtest.sh stop             stop everything (SIGTERM), the poller first
#   gateway-loadtest.sh start-app        a further application on a gateway that runs: with PUSHLOAD_DIR a new
#                                        directory, GATEWAY_DIR the first one, and DEMO_APPLICATION, DEMO_PORT and
#                                        POLLER_HEALTH_PORT its own, it makes the application, its database, its
#                                        service and its poller (stop-app stops them)
#   gateway-loadtest.sh status           the recorded PIDs and whether they run
#   gateway-loadtest.sh kill-gateway     kill -9 the platform (its database stays up)
#   gateway-loadtest.sh start-gateway    start the platform again and wait until the gateway is ready
#   gateway-loadtest.sh restart-gateway  kill -9 and start again without waiting (what loadgen -mode restart runs)
#   gateway-loadtest.sh start-poller | stop-poller    the outbox poller alone (POLLER_FLAGS pass through)
#   gateway-loadtest.sh start-service | stop-service  the service alone
#   gateway-loadtest.sh limits RATE BURST   set the application's publish rate and burst on the gateway (the
#                                        defaults are 500/s and 2,000; `limits default` removes the override)
#   gateway-loadtest.sh backlog          rows waiting in the service's outbox, by status (needs psql)
#   gateway-loadtest.sh log-id           the newest id of the gateway's log (needs psql)
#   gateway-loadtest.sh split FROM_ID    for the pushes logged after FROM_ID: the delay from the service's stamp
#                                        to the gateway's log, as percentiles in ms (needs psql)
#   gateway-loadtest.sh loadgen ARGS...  the load generator against this chain (streams on the gateway)
#
# Environment: PUSHLOAD_DIR (default ${TMPDIR:-/tmp}/push-gateway-load), GATEWAY_DIR (the directory of the
# gateway and the binaries, default PUSHLOAD_DIR), PLATFORM_DIR (a checkout of the
# platform repository; needed by build only), GW_API_PORT (18080), GW_METRICS_PORT (18090),
# DEMO_PORT (18100), POLLER_HEALTH_PORT (19180), DEMO_APPLICATION (pushdemo), DEMO_CLIENT (acme),
# DEMO_PUBLISH_BATCH, POLLER_FLAGS (further flags of `logres outbox`, such as --batch-size 500),
# FC_PUSH_* (the gateway's push.* settings) pass through to the platform.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
dir=${PUSHLOAD_DIR:-${TMPDIR:-/tmp}/push-gateway-load}
gdir=${GATEWAY_DIR:-$dir}
mkdir -p "$gdir/bin" "$dir/logs" "$dir/app"
api=${GW_API_PORT:-18080}
metrics=${GW_METRICS_PORT:-18090}
port=${DEMO_PORT:-18100}
health=${POLLER_HEALTH_PORT:-19180}
app=${DEMO_APPLICATION:-pushdemo}
client=${DEMO_CLIENT:-acme}
base="http://127.0.0.1:$api"

# gwdb is the platform's database URL: ./pgdb's, without the pool size it suggests to the demo.
gwdb() { sed 's/pool_max_conns=[0-9]*&//' "$gdir/gwdb.url"; }

alive() { [ -f "$1" ] && kill -0 "$(cat "$1")" 2>/dev/null; }

stop_pid() { # name, seconds
	if alive "$dir/$1.pid"; then
		kill -TERM "$(cat "$dir/$1.pid")"
		i=0; while alive "$dir/$1.pid"; do i=$((i + 1)); [ $i -gt $(($2 * 10)) ] && break; sleep 0.1; done
	fi
	rm -f "$dir/$1.pid"
}

secrets() {
	# fresh per test directory and kept across restarts: a deployed gateway has one stream secret on every
	# task, so a stream token outlives a restart, and the service keeps its ticket key
	if [ ! -f "$dir/secrets.env" ]; then
		s=$(openssl rand -hex 32)
		k=$(openssl rand 32 | base64 | tr '+/' '-_' | tr -d '=\n')
		printf 'FC_PUSH_STREAM_SECRET=%s\nPUSH_TICKET_KEY=load-1:%s\n' "$s" "$k" >"$dir/secrets.env"
		chmod 600 "$dir/secrets.env"
	fi
}

env_value() { grep "^$1=" "$2" | head -1 | cut -d= -f2-; }

launch_gateway() {
	secrets
	# only what the push chain needs: the API (sync, tokens, settings) and the push gateway. With
	# --database-url no embedded PostgreSQL is started; --embedded-db-path then only says where the dev
	# binary keeps its signing key and application key, which must outlive a restart.
	(
		cd "$gdir"
		FC_PUSH_STREAM_SECRET=$(env_value FC_PUSH_STREAM_SECRET "$gdir/secrets.env") HOME="$gdir/home-gateway" \
			nohup "$gdir/bin/logres" start --api-port "$api" --metrics-port "$metrics" --database-url "$(gwdb)" \
			--seed-dev-admin --embedded-db-path "$gdir/gateway-keys/embedded-pg" --pid-file "$gdir/gateway.pid" \
			--functions=false --ingestor=false --router=false --scheduler=false --stream=false --scheduled-job=false \
			>>"$gdir/logs/gateway.log" 2>&1 &
	)
}

wait_gateway() {
	i=0
	until curl -fs "$base/health/push" >/dev/null 2>&1; do
		i=$((i + 1)); [ $i -gt 600 ] && { echo "the gateway is not ready; see $gdir/logs/gateway.log" >&2; exit 1; }
		sleep 0.2
	done
}

start_gateway() {
	if alive "$gdir/gateway.pid"; then echo "gateway already running" >&2; return; fi
	mkdir -p "$gdir/home-gateway" "$gdir/gateway-keys" "$gdir/logs"
	launch_gateway
	wait_gateway
}

init_app() {
	# the application, its service account (role platform:application-service, confined to the application)
	# and the client, made by the platform's own CLI; the secrets are shown once, into $dir/app/.env
	if [ -f "$dir/app/.env" ]; then return; fi
	HOME="$gdir/home-gateway" "$gdir/bin/logres" init --yes --code "$app" --name "Push demo $app" \
		--client-identifier "$client" --client-name "$client" --root "$dir/app" --api-base-url "$base" \
		--database-url "$(gwdb)" --embedded-db-path "$gdir/gateway-keys/embedded-pg" >"$dir/logs/init.log" 2>&1 ||
		{ echo "logres init failed; see $dir/logs/init.log" >&2; exit 1; }
	chmod 600 "$dir/logs/init.log"
	# the client's id on the platform (clt_...), which init prints: a ticket must name it, see service_env
	sed -n 's/.*client "[^"]*" .*(id=\(clt_[0-9A-Za-z]*\)).*/\1/p' "$dir/logs/init.log" | head -1 >"$dir/client.id"
	[ -s "$dir/client.id" ] || { echo "the client's id was not found in $dir/logs/init.log" >&2; exit 1; }
}

start_pg() { # name (pg: the service's database, gwpg: the platform's), URL file
	if alive "$dir/$1.pid"; then return; fi
	rm -f "$dir/$2"
	nohup "$gdir/bin/pgdb" "$dir/$2" >"$dir/logs/$1.log" 2>&1 &
	echo $! >"$dir/$1.pid"
	i=0
	while [ ! -s "$dir/$2" ]; do
		i=$((i + 1)); [ $i -gt 300 ] && { echo "PostgreSQL did not start; see $dir/logs/$1.log" >&2; exit 1; }
		sleep 0.2
	done
}

service_env() {
	secrets
	PUSH_TICKET_KEY=$(env_value PUSH_TICKET_KEY "$dir/secrets.env")
	FLOWCATALYST_BASE_URL=$base
	FLOWCATALYST_CLIENT_ID=$(env_value FLOWCATALYST_CLIENT_ID "$dir/app/.env")
	FLOWCATALYST_CLIENT_SECRET=$(env_value FLOWCATALYST_CLIENT_SECRET "$dir/app/.env")
	DEMO_DATABASE_URL=$(cat "$dir/db.url")
	DEMO_PORT=$port DEMO_APPLICATION=$app DEMO_CLIENT=$client
	# The gateway logs a push under the platform's id of the client (clt_...), and a stream opened with a
	# ticket hears only the pushes of the client the ticket names. A service's Context names the client by
	# its identifier, so a ticket minted the ordinary way hears nothing (a defect of the chain, not of this
	# script; DEMO_TICKET_CLIENT=$client shows it). The rig's tickets name the id.
	DEMO_TICKET_CLIENT=${DEMO_TICKET_CLIENT:-$(cat "$dir/client.id")}
	export PUSH_TICKET_KEY FLOWCATALYST_BASE_URL FLOWCATALYST_CLIENT_ID FLOWCATALYST_CLIENT_SECRET \
		DEMO_DATABASE_URL DEMO_PORT DEMO_APPLICATION DEMO_CLIENT DEMO_TICKET_CLIENT
}

sync_service() {
	# the rules and the public ticket key reach the gateway as a service's do: the Logres module's sync
	(service_env; "$gdir/bin/push-service" sync >>"$dir/logs/sync.log" 2>&1) ||
		{ echo "service sync failed; see $dir/logs/sync.log" >&2; exit 1; }
}

start_service() {
	if alive "$dir/service.pid"; then echo "service already running" >&2; return; fi
	(service_env; nohup "$gdir/bin/push-service" >>"$dir/logs/service.log" 2>&1 & echo $! >"$dir/service.pid")
	i=0
	until curl -fs "http://127.0.0.1:$port/health/ready" >/dev/null 2>&1; do
		i=$((i + 1)); [ $i -gt 300 ] && { echo "service not ready; see $dir/logs/service.log" >&2; exit 1; }
		sleep 0.1
	done
}

start_poller() {
	if alive "$dir/poller.pid"; then echo "poller already running" >&2; return; fi
	mkdir -p "$dir/home-poller"
	# the service's migrations made outbox_messages, so the poller runs no DDL; it signs in as the
	# application's service account (FLOWCATALYST_CLIENT_ID and _SECRET from the env file)
	# shellcheck disable=SC2086 # POLLER_FLAGS is a list of flags
	HOME="$dir/home-poller" nohup "$gdir/bin/logres" outbox --source-db-url "$(cat "$dir/db.url")" \
		--target-url "$base" --init-schema=false --health-addr "127.0.0.1:$health" --env-file "$dir/app/.env" \
		${POLLER_FLAGS:-} >>"$dir/logs/poller.log" 2>&1 &
	echo $! >"$dir/poller.pid"
	# a new leader sends nothing for 1.2 leases (6 s)
	i=0
	until curl -fs "http://127.0.0.1:$health/health" 2>/dev/null | grep -q '"role":"leader"'; do
		i=$((i + 1)); [ $i -gt 300 ] && { echo "the poller is not leading; see $dir/logs/poller.log" >&2; exit 1; }
		sleep 0.2
	done
}

admin_login() {
	# the dev binary's seeded administrator
	curl -fs -c "$dir/admin.cookies" -o /dev/null -H 'Content-Type: application/json' -H "Origin: $base" \
		-d '{"email":"admin@flowcatalyst.local","password":"DevPassword123!"}' "$base/auth/login"
	chmod 600 "$dir/admin.cookies"
}

case "${1:-}" in
build)
	[ -n "${PLATFORM_DIR:-}" ] || { echo "PLATFORM_DIR is the platform repository's checkout" >&2; exit 2; }
	(cd "$PLATFORM_DIR" && go build -o "$gdir/bin/logres" ./cmd/logres)
	cd "$root"
	(cd examples/push-demo/service && go build -o "$gdir/bin/push-service" .)
	go build -o "$gdir/bin/pgdb" ./examples/push-demo/pgdb
	go build -o "$gdir/bin/loadgen" ./examples/push-demo/loadgen
	;;
start)
	start_pg gwpg gwdb.url; start_pg pg db.url; start_gateway; init_app; sync_service; start_service; start_poller
	echo "ready: gateway $base (pid $(cat "$gdir/gateway.pid")), service 127.0.0.1:$port, poller health 127.0.0.1:$health"
	;;
start-app)
	[ "$gdir" != "$dir" ] || { echo "start-app needs GATEWAY_DIR, the directory the gateway was started in" >&2; exit 2; }
	wait_gateway; init_app; start_pg pg db.url; sync_service; start_service; start_poller
	echo "ready: application $app, service 127.0.0.1:$port, poller health 127.0.0.1:$health"
	;;
stop-app) stop_pid poller 20; stop_pid service 20; stop_pid pg 20 ;;
stop)
	[ "$gdir" = "$dir" ] || { echo "this directory holds an application only: use stop-app" >&2; exit 2; }
	stop_pid poller 20; stop_pid service 20; stop_pid gateway 60; stop_pid pg 20; stop_pid gwpg 20
	;;
status)
	for n in gwpg pg gateway service poller; do
		if alive "$dir/$n.pid"; then echo "$n: running, pid $(cat "$dir/$n.pid")"; else echo "$n: stopped"; fi
	done
	;;
kill-gateway) if alive "$gdir/gateway.pid"; then kill -9 "$(cat "$gdir/gateway.pid")"; fi ;;
start-gateway) start_gateway ;;
restart-gateway)
	if alive "$gdir/gateway.pid"; then kill -9 "$(cat "$gdir/gateway.pid")"; fi
	rm -f "$gdir/gateway.pid"
	# the dead process's listeners are gone at once; start the replacement without waiting for readiness
	launch_gateway
	;;
start-poller) start_poller ;;
stop-poller) stop_pid poller 20 ;;
start-service) start_service ;;
stop-service) stop_pid service 20 ;;
limits)
	admin_login
	if [ "${2:-}" = default ]; then body='{"paused":false}'; else body="{\"publishRate\":$2,\"publishBurst\":$3,\"paused\":false}"; fi
	curl -fs -b "$dir/admin.cookies" -X PUT -H 'Content-Type: application/json' -H "Origin: $base" -d "$body" \
		"$base/api/applications/$app/push/settings"
	echo
	;;
backlog) psql "$(sed 's/[?].*//' "$dir/db.url")" -Atc "SELECT status, count(*) FROM outbox_messages GROUP BY status ORDER BY status" ;;
log-id) psql "$(gwdb)" -Atc "SELECT last_id FROM fw_push_log_head" ;;
split)
	psql "$(gwdb)" -Atc "SELECT 'pushes ' || count(*) || '  stamp-to-log ms: mean ' || round(avg(d)::numeric, 2) || ' p50 ' || round((percentile_cont(0.5) WITHIN GROUP (ORDER BY d))::numeric, 2)
		|| ' p90 ' || round((percentile_cont(0.9) WITHIN GROUP (ORDER BY d))::numeric, 2)
		|| ' p99 ' || round((percentile_cont(0.99) WITHIN GROUP (ORDER BY d))::numeric, 2)
		|| ' max ' || round(max(d)::numeric, 2)
		FROM (SELECT extract(epoch FROM logged_at) * 1000 - (data::jsonb->>'ts')::numeric / 1e6 AS d
		        FROM fw_push_log WHERE id > $2 AND topic LIKE '$app:%') t"
	;;
loadgen)
	shift
	exec "$gdir/bin/loadgen" -app "$app" -host 127.0.0.1 -port "$port" -ports 1 -stream-host 127.0.0.1 -stream-port "$api" \
		-stream-ports 1 -debug-port 0 -metrics-url "http://127.0.0.1:$metrics/metrics" -pid-file "$gdir/gateway.pid" "$@"
	;;
*) sed -n '2,41p' "$0"; exit 2 ;;
esac
