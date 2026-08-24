#!/usr/bin/env bash
# Start/stop this bot. Two independent instances can run side by side:
#
#   ./run.sh start          PAPER  :8796  data/        (default)
#   ./run.sh live           LIVE   :8797  data-live/   REAL MONEY
#   ./run.sh probe          zero-risk live preflight, places nothing fillable
#   ./run.sh stop|stop-live|status
#
# Never use `pkill -f "tsx src/index.ts"` — every other bot in this repo runs that exact
# command line. Everything below is scoped by pidfile and verified against /proc/<pid>/cwd.
set -euo pipefail
cd "$(dirname "$0")"

PAPER_PID=".hound.pid";      PAPER_PORT="${PORT:-8796}";      PAPER_LOG="bot.log"
LIVE_PID=".hound-live.pid";  LIVE_PORT="${LIVE_PORT:-8797}";  LIVE_LOG="bot-live.log"

stop_one() {
  local pidfile="$1" label="$2"
  [[ -f "$pidfile" ]] || return 0
  local pid; pid="$(cat "$pidfile")"
  if kill -0 "$pid" 2>/dev/null; then
    if [[ "$(readlink -f "/proc/$pid/cwd" 2>/dev/null)" == "$(pwd)" ]]; then
      kill "$pid" 2>/dev/null || true
      for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep 0.25; done
      kill -9 "$pid" 2>/dev/null || true
      echo "stopped $label ($pid)"
    else
      echo "pid $pid is not ours — leaving it alone" >&2
    fi
  fi
  rm -f "$pidfile"
}

case "${1:-start}" in
  stop)      stop_one "$PAPER_PID" paper ;;
  stop-live) stop_one "$LIVE_PID"  live  ;;
  stop-all)  stop_one "$PAPER_PID" paper; stop_one "$LIVE_PID" live ;;

  probe)
    DRY_RUN=false npx tsx src/scripts/probe.ts
    ;;

  start|restart)
    stop_one "$PAPER_PID" paper
    DRY_RUN=true PORT="$PAPER_PORT" DATA_DIR=data \
      nohup ./node_modules/.bin/tsx src/index.ts >> "$PAPER_LOG" 2>&1 &
    echo $! > "$PAPER_PID"
    echo "PAPER started $(cat "$PAPER_PID") on :$PAPER_PORT  (log $PAPER_LOG)"
    ;;

  live)
    # Live refuses to start without an explicit confirmation, so it can never be armed
    # by a stray restart, a shell-history recall, or a supervisor loop.
    if [[ "${I_UNDERSTAND_THIS_IS_REAL_MONEY:-}" != "yes" ]]; then
      echo "REFUSING to start live." >&2
      echo "  Run the preflight first:  ./run.sh probe" >&2
      echo "  Then arm it explicitly:   I_UNDERSTAND_THIS_IS_REAL_MONEY=yes ./run.sh live" >&2
      exit 1
    fi
    stop_one "$LIVE_PID" live
    DRY_RUN=false PORT="$LIVE_PORT" DATA_DIR=data-live \
      nohup ./node_modules/.bin/tsx src/index.ts >> "$LIVE_LOG" 2>&1 &
    echo $! > "$LIVE_PID"
    echo "LIVE started $(cat "$LIVE_PID") on :$LIVE_PORT  (log $LIVE_LOG)  *** REAL MONEY ***"
    ;;

  status)
    for pair in "$PAPER_PID:paper::$PAPER_PORT" "$LIVE_PID:live::$LIVE_PORT"; do
      f="${pair%%:*}"; rest="${pair#*:}"; label="${rest%%:*}"; port="${pair##*:}"
      if [[ -f "$f" ]] && kill -0 "$(cat "$f")" 2>/dev/null; then
        echo "$label: running $(cat "$f") on :$port"
      else
        echo "$label: not running"
      fi
    done
    ;;

  *) echo "usage: $0 {start|live|probe|stop|stop-live|stop-all|status|restart}" >&2; exit 1 ;;
esac
