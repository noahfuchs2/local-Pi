# local-Pi

Pi als Coding-Agent auf Linux Mint – in einem **rootless Podman**-Container, ohne VM und ohne Bestätigungsdialoge bei jedem Befehl.

## Idee

- **Kein Human-in-the-Loop:** Pi arbeitet autonom.
- **Technische Grenze statt Dialoge:** Der Container sieht nur das angegebene Projektverzeichnis, keine Host-Credentials (`~/.ssh`, `~/.config`, Docker-Socket …).
- **Wenig RAM:** Standardlimits 2 GiB RAM / 3 GiB inkl. Swap / 256 Prozesse.
- **Modelle über die Arena API:**
  - Claude Opus 5.6 (`arena-claude/claude-opus-5-6`) für bestehende Codebasen, Debugging, Refactoring
  - GPT-6.3 Astra (`arena-openai/gpt-6.3-astra`) für neue Web-Apps, Frontend, UI

## Start

```bash
chmod +x setup.sh run-pi.sh uninstall.sh container/entrypoint.sh
./setup.sh
```

Das Setup installiert fehlende Pakete (Podman & rootless-Unterstützung, Git, curl, jq), fragt einmalig den Arena-Key ab, speichert ihn als `~/.config/local-pi/arena.env` (Rechte `0600`, **nie** ins Repo), testet die Arena-API und baut das Image `local-pi:latest`.

Danach:

```bash
./run-pi.sh /pfad/zu/deinem/projekt
./run-pi.sh . -p "Analysiere das Projekt, führe die Tests aus und behebe die wichtigsten Fehler."
./run-pi.sh . --model arena-claude/claude-opus-5-6
./run-pi.sh . --model arena-openai/gpt-6.3-astra
```

Im Container liegt das Projekt unter `/workspace`, Pi-Sessions in einem separaten Volume (`local-pi-agent`).

## Weboberfläche (optional)

Statt langer Terminal-Befehle gibt es eine kleine lokale Oberfläche
(nur `127.0.0.1`, nur Python-Standardbibliothek, kein Extra-Download):

```bash
~/dev/local-Pi/start-webui.sh
```

Dann im Browser öffnen: <http://127.0.0.1:8765>

Dort Projekt aus `~/dev/` wählen (oder neu erstellen), Modell und Aufgabe
angeben, „Pi starten“ klicken – die Ausgabe läuft live mit, und eine
vorhandene `index.html` kann direkt im Browser geöffnet werden.
Pi arbeitet dabei wie gehabt nur im gewählten Projektordner im Container.

Die WebUI nutzt Pis JSON-Modus und zeigt live, was Pi tut: Tool-Aufrufe
(z. B. `bash`, `write`) mit Ergebnissen, Thinking- und Text-Ausgabe.
Zusätzlich zeigt sie Session-ID, Thinking-Level, Token-Summen
(Input/Output/Cache) und eine Kostenschätzung aus Pis Preisdaten
(`config/models.json`: Opus $4/$20, Astra $8/$40 pro 1 Mio. Tokens).
Die Original-Events von Pi lassen sich im Rohdaten-Bereich vollständig
ansehen. Standardmäßig beginnt jeder Lauf eine **neue** Session; mit
„Letzte Session fortsetzen“ wird per `-c` die letzte Session desselben
Projekts weitergenutzt.

## Ressourcen anpassen

```bash
LOCAL_PI_MEMORY=3g LOCAL_PI_MEMORY_SWAP=4g ./run-pi.sh /pfad/zu/deinem/projekt
LOCAL_PI_TIMEOUT=1800 ./run-pi.sh . -p "..."   # 30 Min. hartes Zeitlimit
```

## Sicherheitshinweise

- Der Arena-Key wird als Umgebungsvariable in den Container gegeben und ist dort für Prozesse lesbar. Deshalb: **separaten Key mit kleinem Budget verwenden**, keine weiteren Credentials in den Container geben, Key nie committen oder loggen.
- Der Container hat Internetzugriff (Pakete, Git, Arena-API) – das ist gewollt, bedeutet aber: Nur vertrauenswürdige Projekte/Extensions darin ausführen.
- Vor großen Läufen einen Git-Checkpoint machen (`git commit`), dann sind Agent-Änderungen jederzeit rückgängig zu machen.
- `run-pi.sh` verweigert `/` und dein komplettes Home-Verzeichnis als Projekt.

## Deinstallieren

```bash
./uninstall.sh              # Image + Session-Volume entfernen
./uninstall.sh --purge-key  # zusätzlich die lokale Arena-Key-Datei löschen
```

## Dateien

| Datei | Zweck |
|---|---|
| `setup.sh` | Host-Pakete, Key-Abfrage, API-Test, Image-Build |
| `run-pi.sh` | Startet Pi rootless im Container (nur Projekt-Mount) |
| `uninstall.sh` | Image/Volume/Key entfernen |
| `start-webui.sh` + `webui/` | Lokale Weboberfläche auf 127.0.0.1:8765 (mit Live-Tool-Anzeige) |
| `check-isolation.sh` | Prüft die Container-Isolation gegen den Host |
| `container/Containerfile` | Schlankes Node-Image mit Pi, Git, Python, Build-Tools |
| `container/entrypoint.sh` | Kopiert `models.json` ins Pi-Volume, startet Pi |
| `config/models.json` | Arena-Provider (ohne Secret – Key via `$ARENA_API_KEY`) |

## Fehlerbehebung

- **Podman fehlt:** `sudo apt install podman uidmap slirp4netns fuse-overlayfs`, danach `podman run --rm docker.io/library/hello-world` (ohne `sudo`) testen.
- **Modell fehlt in Pi:** Image neu bauen (`./setup.sh`), Pi speichert die Modellliste im Volume.
- **Dateien gehören „Root“:** Container immer rootless und ohne `sudo` starten (`--userns=keep-id` ist gesetzt).
- **Speicher zu knapp:** andere Programme schließen, dann `LOCAL_PI_MEMORY`/`LOCAL_PI_MEMORY_SWAP` vorsichtig erhöhen.
