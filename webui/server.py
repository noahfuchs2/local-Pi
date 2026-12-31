#!/usr/bin/env python3
"""Kleine, lokale Weboberfläche für local-Pi (nur Python-Standardbibliothek).

Bindet ausschliesslich an 127.0.0.1. Projekte sind nur Ordner direkt unter
~/dev (LOCAL_PI_DEV_ROOT). Gestartet wird wie bisher über run-pi.sh im
rootless Podman-Container; die Webseite führt selbst keine Shell-Befehle aus
ausser dem fest verdrahteten run-pi.sh-Aufruf und optional xdg-open für eine
Ergebnisdatei im gewählten Projektordner.
"""
import json
import os
import re
import shlex
import signal
import subprocess
import threading
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

REPO_ROOT = Path(__file__).resolve().parent.parent
DEV_ROOT = Path(os.environ.get("LOCAL_PI_DEV_ROOT", "~/dev")).expanduser()
INDEX_HTML = REPO_ROOT / "webui" / "index.html"
RUN_SCRIPT = Path(os.environ.get("LOCAL_PI_RUN_SCRIPT", str(REPO_ROOT / "run-pi.sh")))
OPEN_CMD = os.environ.get("LOCAL_PI_OPEN_CMD", "xdg-open")
HOST = "127.0.0.1"
PORT = int(os.environ.get("LOCAL_PI_WEB_PORT", "8765"))
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
EXCLUDED = {"local-Pi"}
MODELS = {
    "arena-claude/claude-opus-5-6",
    "arena-openai/gpt-6.3-astra",
}
MAX_OUTPUT = 500_000

RUNS = {}
RUNS_LOCK = threading.Lock()


def project_path(name):
    if not isinstance(name, str) or not NAME_RE.match(name) or name in EXCLUDED:
        return None
    path = (DEV_ROOT / name).resolve()
    if DEV_ROOT.resolve() not in path.parents:
        return None
    return path


def list_projects():
    DEV_ROOT.mkdir(parents=True, exist_ok=True)
    projects = []
    for entry in sorted(DEV_ROOT.iterdir(), key=lambda p: p.name.lower()):
        if not entry.is_dir() or entry.name in EXCLUDED or entry.name.startswith("."):
            continue
        if not NAME_RE.match(entry.name):
            continue
        projects.append({
            "name": entry.name,
            "has_index_html": (entry / "index.html").is_file(),
        })
    return projects


def public_run(run):
    with RUNS_LOCK:
        return {
            "id": run["id"],
            "project": run["project"],
            "model": run["model"],
            "status": run["status"],
            "exit_code": run["exit_code"],
            "output": "".join(run["output"]),
            "created_at": run["created_at"],
            "continue_session": bool(run.get("continue_session")),
            "stats": dict(run.get("stats") or {}),
            "events": list(run.get("events") or []),
        }


def format_args(tool, args):
    if not isinstance(args, dict):
        return str(args)[:300]
    if tool == "bash" and args.get("command"):
        return str(args["command"])[:300]
    for key in ("path", "file_path", "pattern", "target"):
        if args.get(key):
            return str(args[key])[:300]
    return json.dumps(args, ensure_ascii=False)[:300]


def result_text(result):
    if not isinstance(result, dict):
        return ""
    parts = []
    for item in result.get("content") or []:
        if isinstance(item, dict) and item.get("text"):
            parts.append(str(item["text"]))
    return "\n".join(parts)[:500]


def add_usage_totals(stats, usage):
    if not isinstance(usage, dict):
        return
    totals = stats.setdefault("totals", {
        "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
    })
    for key in ("input", "output", "cacheRead", "cacheWrite", "totalTokens"):
        try:
            totals[key] = int(totals.get(key) or 0) + int(usage.get(key) or 0)
        except (TypeError, ValueError):
            pass
    cost = usage.get("cost") or {}
    if isinstance(cost, dict) and cost.get("total") is not None:
        try:
            totals["cost_total"] = float(totals.get("cost_total") or 0) + float(cost["total"])
        except (TypeError, ValueError):
            pass
    stats["last_usage"] = usage


def translate_event(obj, run=None):
    """Pi-JSON-Events (siehe Pi-Doku 'JSON Event Stream') in lesbare Zeilen.

    Aktualisiert ausserdem die Statistiken des Laufs (Session-ID, Modell,
    Thinking-Level, Token-/Kosten-Summen), die die WebUI anzeigt.
    """
    stats = (run or {}).get("stats")
    kind = obj.get("type")
    if kind == "session":
        if stats is not None:
            stats["session_id"] = obj.get("id")
            stats["cwd"] = obj.get("cwd")
        return "● Session gestartet\n"
    if kind == "agent_start":
        return "▶ Pi arbeitet …\n"
    if kind == "agent_end":
        if stats is not None:
            stats["will_retry"] = bool(obj.get("willRetry"))
            stats["messages"] = len(obj.get("messages") or [])
        return "↻ Pi setzt automatisch fort …\n" if obj.get("willRetry") else ""
    if kind == "agent_settled":
        if stats is not None:
            stats["aborted"] = bool(obj.get("aborted"))
        return "■ Abgeschlossen.\n"
    if kind == "thinking_level_changed":
        if stats is not None:
            stats["thinking_level"] = obj.get("level")
        return f"\n🧠 Thinking-Level: {obj.get('level')}\n"
    if kind == "compaction_start":
        return "… Kontext wird verdichtet …\n"
    if kind == "compaction_end":
        return "… Kontext verdichtet.\n"
    if kind == "message_update":
        if stats is not None and isinstance(obj.get("usage"), dict):
            stats["last_usage"] = obj["usage"]
        ev = obj.get("assistantMessageEvent") or {}
        et = ev.get("type")
        if et == "text_delta":
            return str(ev.get("delta") or "")
        if et == "thinking_start":
            return "\n💭 "
        if et == "thinking_delta":
            return str(ev.get("delta") or "")
        if et == "thinking_end":
            return "\n"
        if et == "error":
            err = ev.get("error") or {}
            msg = err.get("message") if isinstance(err, dict) else str(err)
            return f"\n✗ Fehler: {msg}\n"
        return ""
    if kind == "message_end":
        message = obj.get("message") or {}
        if message.get("role") != "assistant":
            return ""
        if stats is not None:
            if message.get("model"):
                stats["model"] = message["model"]
            if message.get("stopReason"):
                stats["stop_reason"] = message["stopReason"]
            if message.get("errorMessage"):
                stats["error_message"] = message["errorMessage"]
            add_usage_totals(stats, message.get("usage"))
        if message.get("stopReason") == "error" and message.get("errorMessage"):
            return f"\n✗ Fehler: {message['errorMessage']}\n"
        return "\n"
    if kind == "tool_execution_start":
        tool = obj.get("toolName", "?")
        return f"\n🔧 {tool}: {format_args(tool, obj.get('args'))}\n"
    if kind == "tool_execution_update":
        text = result_text(obj.get("partialResult"))
        return f"  … {text}\n" if text.strip() else ""
    if kind == "tool_execution_end":
        tool = obj.get("toolName", "?")
        failed = bool(obj.get("isError"))
        ms = obj.get("durationMs")
        dauer = ""
        if isinstance(ms, (int, float)):
            dauer = f" ({ms / 1000:.1f}s)" if ms >= 1000 else f" ({int(ms)}ms)"
        text = result_text(obj.get("result")) if tool == "bash" else ""
        line = f"\n{'✗' if failed else '✓'} {tool} fertig{dauer}\n"
        if text.strip():
            line += f"  {text}\n"
        return line
    return ""


def pump_output(run, proc):
    try:
        for line in proc.stdout:
            stripped = line.strip()
            if not stripped:
                continue
            event_obj = None
            try:
                obj = json.loads(stripped)
                text = translate_event(obj, run) if isinstance(obj, dict) else ""
                if isinstance(obj, dict):
                    event_obj = obj
            except Exception:
                text = line if line.endswith("\n") else line + "\n"
                event_obj = {"type": "raw", "text": stripped}
            if event_obj is not None:
                with RUNS_LOCK:
                    events = run.setdefault("events", [])
                    events.append(event_obj)
                    if len(events) > 2000:
                        del events[: len(events) - 2000]
            if not text:
                continue
            with RUNS_LOCK:
                run["output"].append(text)
                total = sum(len(x) for x in run["output"])
                while total > MAX_OUTPUT and run["output"]:
                    total -= len(run["output"].pop(0))
    except Exception:
        pass
    finally:
        code = proc.wait()
        with RUNS_LOCK:
            run["exit_code"] = code
            run["status"] = "done" if code == 0 else "error"


class Handler(BaseHTTPRequestHandler):
    server_version = "LocalPiWeb/1.0"

    def log_message(self, fmt, *args):  # keine Log-Flut, keine Inhalte loggen
        pass

    def host_ok(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        if host not in ("127.0.0.1", "localhost"):
            return False
        origin = self.headers.get("Origin")
        if origin:
            if urlparse(origin).hostname not in ("127.0.0.1", "localhost"):
                return False
        return True

    def send_json(self, obj, status=200):
        data = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0 or length > 1_000_000:
            return None
        try:
            return json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            return None

    def do_GET(self):
        if not self.host_ok():
            return self.send_json({"error": "host_not_allowed"}, 403)
        path = urlparse(self.path).path
        if path == "/":
            try:
                data = INDEX_HTML.read_bytes()
            except FileNotFoundError:
                return self.send_json({"error": "index_missing"}, 500)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        elif path == "/api/health":
            self.send_json({"ok": True})
        elif path == "/api/projects":
            self.send_json({"projects": list_projects(), "dev_root": str(DEV_ROOT)})
        elif path == "/api/runs":
            with RUNS_LOCK:
                runs = [public_run(r) for r in RUNS.values()]
            self.send_json({"runs": runs})
        elif path.startswith("/api/runs/"):
            run_id = path.rsplit("/", 1)[-1]
            with RUNS_LOCK:
                run = RUNS.get(run_id)
            if not run:
                return self.send_json({"error": "run_not_found"}, 404)
            self.send_json(public_run(run))
        else:
            self.send_json({"error": "not_found"}, 404)

    def do_POST(self):
        if not self.host_ok():
            return self.send_json({"error": "host_not_allowed"}, 403)
        path = urlparse(self.path).path
        body = self.read_json()
        if body is None:
            return self.send_json({"error": "invalid_json"}, 400)

        if path == "/api/projects":
            name = body.get("name", "")
            target = project_path(name)
            if target is None:
                return self.send_json({"error": "invalid_name"}, 400)
            DEV_ROOT.mkdir(parents=True, exist_ok=True)
            try:
                target.mkdir(exist_ok=False)
            except FileExistsError:
                return self.send_json({"error": "already_exists"}, 409)
            return self.send_json({"project": {"name": name, "has_index_html": False}}, 201)

        if path == "/api/runs":
            target = project_path(body.get("project", ""))
            model = body.get("model", "")
            prompt = (body.get("prompt") or "").strip()
            try:
                timeout = int(body.get("timeout") or 3600)
            except (TypeError, ValueError):
                timeout = 3600
            timeout = max(0, min(timeout, 86400))
            if target is None or not target.is_dir():
                return self.send_json({"error": "project_not_found"}, 404)
            if model not in MODELS:
                return self.send_json({"error": "model_not_allowed"}, 400)
            if not prompt or len(prompt) > 10000:
                return self.send_json({"error": "invalid_prompt"}, 400)

            env = dict(os.environ)
            if timeout > 0:
                env["LOCAL_PI_TIMEOUT"] = str(timeout)
            else:
                env.pop("LOCAL_PI_TIMEOUT", None)

            continue_session = bool(body.get("continue_session"))

            # --mode json: Pi sendet jede Aktion als Event, die WebUI zeigt
            # Tool-Aufrufe und Text live an statt erst am Ende.
            # -c setzt die letzte Session dieses Projekts fort statt einer neuen.
            cmd = [str(RUN_SCRIPT), str(target), "--model", model]
            if continue_session:
                cmd.append("-c")
            cmd += ["--mode", "json", "-p", prompt]
            try:
                proc = subprocess.Popen(
                    cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                    text=True, bufsize=1, env=env, start_new_session=True,
                )
            except Exception as exc:
                return self.send_json({"error": f"start_failed: {exc}"}, 500)

            import time
            run = {
                "id": uuid.uuid4().hex[:12],
                "project": target.name,
                "model": model,
                "status": "running",
                "exit_code": None,
                "output": [],
                "events": [],
                "stats": {},
                "continue_session": continue_session,
                "created_at": int(time.time()),
                "proc": proc,
            }
            with RUNS_LOCK:
                RUNS[run["id"]] = run
            threading.Thread(target=pump_output, args=(run, proc), daemon=True).start()
            return self.send_json(public_run(run), 201)

        if path.startswith("/api/runs/") and path.endswith("/stop"):
            run_id = path.split("/")[2]
            with RUNS_LOCK:
                run = RUNS.get(run_id)
            if not run:
                return self.send_json({"error": "run_not_found"}, 404)
            proc = run.get("proc")
            if proc and proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except Exception:
                    try:
                        proc.terminate()
                    except Exception:
                        pass
            return self.send_json(public_run(run))

        if path == "/api/open":
            target = project_path(body.get("project", ""))
            filename = body.get("file") or "index.html"
            if target is None or Path(filename).name != filename:
                return self.send_json({"error": "invalid_file"}, 400)
            file_path = (target / filename).resolve()
            if target.resolve() not in file_path.parents or not file_path.is_file():
                return self.send_json({"error": "file_not_found"}, 404)
            try:
                opener = shlex.split(OPEN_CMD) or ["xdg-open"]
                subprocess.Popen([*opener, str(file_path)],
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 start_new_session=True)
            except Exception as exc:
                return self.send_json({"error": f"open_failed: {exc}"}, 500)
            return self.send_json({"ok": True, "file": filename})

        return self.send_json({"error": "not_found"}, 404)


def main():
    DEV_ROOT.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"local-Pi WebUI: http://{HOST}:{PORT}  (Projekte: {DEV_ROOT})", flush=True)
    print("Beenden mit Ctrl+C", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
