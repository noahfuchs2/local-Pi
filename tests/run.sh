#!/usr/bin/env bash
# Tests für lpi ohne echtes Podman. Aufruf: tests/run.sh
set -uo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"; export REPO
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin" "$T/home" "$T/My App"
ln -s "$REPO/tests/fake-podman" "$T/bin/podman"
export PATH="$T/bin:$PATH" HOME="$T/home" FAKE_LOG="$T/log" FAKE_RUNNING="$T/running"
export LPI_IMAGE=test LPI_STATE="$T/state" LPI_KEY_FILE="$T/key"
export GIT_CONFIG_GLOBAL="$T/gitconfig" GIT_CONFIG_SYSTEM=/dev/null
git config --global user.name Test; git config --global user.email t@x
git config --global init.defaultBranch main
unset ARENA_API_KEY LPI_OPENROUTER
echo 'ARENA_API_KEY=geheimer-key' > "$T/key"
P="$T/My App"
fails=0
t() { local name="$1"; shift; if "$@" > "$T/out" 2>&1; then echo "ok   $name"; else echo "FAIL $name"; sed 's/^/     /' "$T/out"; fails=1; fi; }
not() { ! "$@"; }
lpi() { "$REPO/lpi" -C "$P" "$@" < /dev/null; }
has() { local text="$1"; shift; "$@" > "$T/has" 2>&1; grep -qF -- "$text" "$T/has" || { cat "$T/has"; return 1; }; }
agent() { FAKE_AGENT="$1" lpi "${@:2}" run aufgabe; }

echo eins > "$P/a.txt"
t "Ordner ohne Git wird abgelehnt" has "kein Git-Projekt" lpi run x
git -C "$P" init -q; printf '.env\n' > "$P/.gitignore"
git -C "$P" add -A; git -C "$P" commit -qm Start
echo SECRET > "$P/.env"
git -C "$P" remote add origin https://user:token@example.com/x.git
t "run legt Klon an" agent 'echo zwei >> a.txt; git commit -qam "Agent"'
W="$(echo "$T"/state/*/main/work)"
t "Original bleibt unverändert" grep -qx eins "$P/a.txt"
t ".env landet nicht im Klon" test ! -e "$W/.env"
t "Token aus Remote-URL entfernt" has "https://example.com/x.git" git -C "$W" remote get-url origin
t "Key steht nie in Podman-Argumenten" not grep -q geheimer-key "$T/log"
t "nur das Gate bekommt den Key" test "$(grep -c 'e ARENA_API_KEY' "$T/log")" = 1
t "Agent ohne Capabilities" grep -q 'cap-drop=ALL.*-pi ' "$T/log"
t "Projektordner wird nie gemountet" not grep -qF "$(printf '%q' "$P:")" "$T/log"
t "diff zeigt Commit" has "+zwei" lpi diff
t "nicht committete Änderung" agent 'echo neu > b.txt'
t "diff enthält Snapshot" has "+neu" lpi diff
t "Snapshot lässt Arbeitsordner in Ruhe" has "?? b.txt" git -C "$W" status --porcelain
t "apply fragt ohne Terminal nicht einfach durch" has "bitte -y" lpi apply
t "Original weiter unverändert" test ! -e "$P/b.txt"
t "apply übernimmt" lpi -y apply
t "Dateien sind da" grep -qx neu "$P/b.txt"
t "danach nichts Neues" has "Keine neuen" lpi diff
echo host > "$P/h.txt"; git -C "$P" add h.txt; git -C "$P" commit -qm Host
agent 'git add -A; git commit -qm b' >/dev/null 2>&1
t "sync" lpi sync
t "Host-Commit ist im Klon" test -e "$W/h.txt"
t "nach sync kein Unterschied" has "Keine neuen" lpi diff
t "zweite Runde: Agent arbeitet weiter" agent 'echo drei >> a.txt; mkdir -p .vscode; echo {} > .vscode/tasks.json; ln -s /etc/passwd link; git add -A; git commit -qm c'
t "apply warnt vor riskanten Dateien" has ".vscode/tasks.json" lpi -y apply
t "drei angekommen" grep -qx drei "$P/a.txt"
t "Symlink wird gemeldet" grep -qF "link (Symlink)" "$T/has"

# Bösartiges Repo: Nichts davon darf außerhalb des Containers laufen.
# fake-podman setzt IN_CONTAINER, der Schadcode meldet sich nur ohne.
cat > "$T/payload" <<EOF
#!/bin/sh
[ -n "\$IN_CONTAINER" ] && touch "$T/inside" || touch "$T/pwned"
exit 1
EOF
chmod +x "$T/payload"
export PAYLOAD="$T/payload"
# shellcheck disable=SC2016  # wird erst im "Container" ausgewertet
agent 'for h in post-checkout post-merge pre-commit reference-transaction post-index-change; do cp "$PAYLOAD" .git/hooks/$h; done
git config core.fsmonitor "$PAYLOAD"; git config uploadpack.packObjectsHook "$PAYLOAD"
git config core.pager "$PAYLOAD"; git config diff.external "$PAYLOAD"
rm -f .git/hooks/reference-transaction; echo x > evil.txt' >/dev/null 2>&1
rm -f "$T/inside"
t "diff trotz bösartiger Git-Konfiguration" has "+x" lpi diff
t "Schadcode war wirklich scharf" test -e "$T/inside"
t "apply trotz bösartiger Git-Konfiguration" lpi -y apply
echo h2 > "$P/h2.txt"; git -C "$P" add h2.txt; git -C "$P" commit -qm h2
lpi sync >/dev/null 2>&1; lpi list >/dev/null 2>&1
t "kein Schadcode auf dem Host ausgeführt" test ! -e "$T/pwned"
t "Host-Konfiguration bleibt unberührt" not grep -Eq 'fsmonitor|external' "$P/.git/config"

t "paralleler Task" agent 'echo p > p.txt' -t zwei
t "eigener Klon je Task" test -e "$T/state/"*/zwei/work/p.txt
t "eigenes Volume je Task" grep -q -- '-zwei-home:/home/node' "$T/log"
t "list zeigt beide" has "zwei" lpi list
touch "$FAKE_RUNNING"
t "läuft schon" has "läuft schon" lpi run x
rm "$FAKE_RUNNING"
: > "$T/log"
t "ohne Firewall kein Agent" not env FAKE_GATE_BROKEN=1 "$REPO/lpi" -C "$P" run x
t "Agent wurde wirklich nicht gestartet" not grep -q -- '--name [^ ]*-pi ' "$T/log"
t "Exit-Code des Agenten kommt an" not agent 'exit 7'
t "ungültiger Task-Name" has "Task-Name" lpi -t ../x run x
t "run mit Port" lpi -p 3000 run x
t "Port nur auf localhost" grep -q '127.0.0.1:3000:3000' "$T/log"
t "rm" lpi -y -t zwei rm
t "rm löscht nur diesen Task" test -e "$W" -a ! -e "$(dirname "$(dirname "$W")")/zwei"
# OpenRouter: Der Key bleibt auf dem Host und im Gate.
: > "$T/log"
t "ohne OpenRouter-Key" lpi run x
t "Agent wird dann nicht umgeleitet" not grep -q LPI_OPENROUTER "$T/log"
echo 'OPENROUTER_API_KEY=sk-or-geheim' >> "$T/key"
: > "$T/log"
t "mit OpenRouter-Key" lpi run x
t "Gate bekommt den OpenRouter-Key" grep -q 'e OPENROUTER_API_KEY .*gate\.sh' "$T/log"
t "Agent bekommt ihn nicht" not grep -q 'e OPENROUTER_API_KEY .*-pi ' "$T/log"
t "Agent erfährt nur, dass es ihn gibt" grep -q 'e LPI_OPENROUTER=1 ' "$T/log"
t "OpenRouter-Key steht nie in Podman-Argumenten" not grep -q sk-or-geheim "$T/log"

A="$T/agent"; mkdir -p "$A"
entry() { env HOME="$T/home" LPI_DIR="$REPO" PI_CODING_AGENT_DIR="$A" "$@" "$REPO/container/entrypoint.sh" bash -c true; }
echo '{"openrouter":{"type":"api_key","key":"sk-or-alt"},"other":{"type":"api_key","key":"bleibt"}}' > "$A/auth.json"
chmod 600 "$A/auth.json"
t "Start ohne Host-Key" entry
t "lässt den Login in Ruhe" grep -q sk-or-alt "$A/auth.json"
t "und OpenRouter direkt" test "$(jq '.providers.openrouter.baseUrl' "$A/models.json")" = null
t "Warmhalten ist eingerichtet" test -f "$A/extensions/lpi-cache.ts"
t "Start mit Host-Key" entry LPI_OPENROUTER=1
t "OpenRouter läuft über das Gate" test "$(jq -r '.providers.openrouter.baseUrl' "$A/models.json")" = http://127.0.0.1:4180/openrouter
t "Arena bleibt eingetragen" jq -e '.providers["arena-claude"]' "$A/models.json"
t "Cache-Lebensdauer bleibt trotz Umleitung" test "$(jq '.providers.openrouter.modelOverrides["anthropic/claude-sonnet-5.6"].promptCache.short' "$A/models.json")" = 300
t "alte Key-Kopie ist weg" not grep -q sk-or-alt "$A/auth.json"
t "andere Logins bleiben" grep -q bleibt "$A/auth.json"
t "auth.json bleibt privat" test "$(stat -c %a "$A/auth.json")" = 600

# Kostenbuch: Das Gate meldet, lpi sammelt ein, der Agent liest nur.
L="$(echo "$T"/state/ledger/*)"
export FAKE_GATE_LOG="$T/gate.log" FAKE_VOLUMES="$T/volumes"
line() { printf 'lpi-usage {"v":1,"rid":"%s","ts":"2027-01-01T10:00:00Z","via":"openrouter","api":"messages","model":"m","status":200,"maxTokens":900,"input":10,"output":5,"cacheRead":0,"cacheWrite":0,"cost":%s,"promptCost":0.5}\n' "$1" "$2"; }
{ echo 'gate: bereit auf 127.0.0.1:4180'; line a 1.25; line b 0.5; } > "$FAKE_GATE_LOG"
rm -f "$L/main.jsonl"; : > "$T/log"
t "run meldet die Kosten" has "Diese Sitzung: 2 Anfragen, \$1.75" lpi run x
t "Kostenbuch gefüllt" test "$(grep -c '"rid"' "$L/main.jsonl")" = 2
t "nur Verbrauchszeilen" not grep -q bereit "$L/main.jsonl"
t "Kostenbuch bleibt privat" test "$(stat -c %a "$L/main.jsonl")" = 600
t "Host-Pfad steht nicht im Kostenbuch" grep -qx 'My App' "$L/project"
t "Agent liest nur" grep -q 'ledger/[^ ]*:/run/lpi/ledger:ro .*-pi \|-pi .*ledger/[^ ]*:/run/lpi/ledger:ro' "$T/log"
t "Gate-Ausgabe ist lesbar gespeichert" grep -q 'log-driver=k8s-file.*gate\.sh' "$T/log"
rm -f "$L/main.jsonl"
touch "$FAKE_LOG.pod.lpi-$(basename "$L")-main" # Rest eines abgestürzten Laufs
t "Lauf nach Absturz" lpi run x
t "dessen Kosten gehen nicht verloren" test "$(grep -c '"rid"' "$L/main.jsonl")" = 4
rm "$FAKE_GATE_LOG"

session() { # Volume-Name
    mkdir -p "$FAKE_VOLUMES/$1/.pi/agent/sessions/w"
    printf '%s\n' '{"type":"session","id":"s1"}' \
        '{"type":"message","id":"u","parentId":null,"message":{"role":"user","content":"Bau den Login"}}' \
        '{"type":"message","id":"a","parentId":"u","message":{"role":"assistant","model":"m","responseId":"x","timestamp":1798797600000,"content":[],"usage":{"input":1000,"output":10,"cacheRead":0,"cacheWrite":0,"cost":{"input":0.25,"total":0.25}}}}' \
        > "$FAKE_VOLUMES/$1/.pi/agent/sessions/w/s.jsonl"
}
session "lpi-$(basename "$L")-main-home"
: > "$T/log"
t "report" has "Gesamt \$2.00 in 3 Anfragen" lpi report
t "report zeigt die Session" grep -q 'Bau den Login' "$T/has"
t "report ohne Netz" grep -q -- '--network none .*report\.mjs' "$T/log"
t "report liest Volumes nur" grep -q 'main-home:/data/sessions/[^ ]*:ro' "$T/log"
t "report --all von überall" has "Gesamt \$2.00" "$REPO/lpi" -C "$T" report --all
t "report als JSON" has '"total": 2' lpi report --json
t "report je Task" has 'Noch keine Kosten' lpi -t leer report
t "report je Zeitraum" has 'Noch keine Kosten' lpi report --days 0.0001
t "--days braucht eine Zahl" has "Zahl" lpi report --days x

touch "$FAKE_RUNNING" "$FAKE_LOG.pod.lpi-$(basename "$L")-main"; line live 4 > "$T/live.log"
t "report mit laufendem Agenten" has "Gesamt \$6.00" env FAKE_GATE_LOG="$T/live.log" "$REPO/lpi" -C "$P" report
rm "$FAKE_RUNNING" "$FAKE_LOG.pod.lpi-$(basename "$L")-main"
t "rm sichert die Ursachen" lpi -y rm
t "Kostenbuch bleibt nach rm" test -s "$L/main.jsonl" -a -s "$L/main.context.jsonl"
rm -rf "$FAKE_VOLUMES"
t "report nach rm vollständig" has 'Bau den Login' lpi report

t "Gate" node "$REPO/tests/gate.mjs"
t "Kostenbericht" node "$REPO/tests/report.mjs"
[ "$fails" = 0 ] && echo "Alle Tests bestanden."
exit "$fails"
