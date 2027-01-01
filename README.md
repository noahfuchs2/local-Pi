# local-Pi

`lpi` startet den Coding-Agenten Pi autonom in rootless Podman. Statt jeden Befehl
zu bestätigen, prüfst du am Ende das Ergebnis: Der Agent arbeitet in einem eigenen
Git-Klon, und du übernimmst seine Änderungen mit einem Befehl.

## Einrichten

Für Linux Mint, Ubuntu und Debian:

```bash
./lpi setup     # Pakete, API-Keys, Image, Befehl `lpi` in ~/.local/bin
lpi doctor      # prüft die Isolation auf deinem Rechner
```

## Arbeiten

```bash
cd ~/dev/mein-projekt
lpi                                  # interaktiv
lpi run "Behebe die fehlschlagenden Tests"
lpi diff                             # ansehen
lpi apply                            # in den aktuellen Branch übernehmen
```

| Ziel | Befehl |
|---|---|
| Modell wählen | `lpi -m opus` oder `lpi -m astra` |
| Letzte Session fortsetzen | `lpi -c` |
| Zweiter Agent parallel | `lpi -t login run "Baue den Login"` |
| Dessen Änderungen übernehmen | `lpi -t login apply` |
| Dev-Server im Browser öffnen | `lpi -p 3000`, dann <http://localhost:3000> |
| Eigene neue Commits weitergeben | `lpi sync` |
| Kosten auswerten | `lpi report` |
| Log mitgeben | `cat fehler.log \| lpi run "Finde die Ursache"` |
| Optionen direkt an Pi | `lpi -- --thinking max` |

`lpi help` zeigt alle Befehle und Einstellungen.

Der Agent sieht nur, was committet ist. Dateien wie `.env` und offene Änderungen
bleiben bei dir. Braucht er eine solche Datei, lege sie bewusst in seinen
Arbeitsordner unter `~/.local/share/lpi/`.

## OpenRouter

`lpi setup` fragt optional nach einem OpenRouter-Key. Er gilt für alle Projekte und
Tasks und liegt neben dem Arena-Key in `~/.config/local-pi/arena.env`
(`OPENROUTER_API_KEY=…`, dort auch ändern oder löschen). In Pi wählst du die Modelle
wie gewohnt mit `/model`. **Kein `/login`:** Damit läge der Key beim Agenten. Ein
früherer Login wird beim nächsten Start aus dem Task entfernt.

## Kosten

`lpi report` zeigt für das aktuelle Projekt, wofür das Geld ging: Kostenarten,
Modelle, Sessions, Tage, Gründe für neu geschriebenen Cache, teure Inhalte und was
das Warmhalten bringt.

| Option | Wirkung |
|---|---|
| `--all` | alle Projekte |
| `--days 7` | nur die letzten 7 Tage |
| `-t NAME` | nur ein Task |
| `--json` | die Zusammenfassung zum Weiterverarbeiten |
| `--requests` | jede Anfrage einzeln als Tabelle, mit `--json` eine JSON-Zeile je Anfrage |

Den Agenten kannst du fragen: „Werte die Kosten aus und schlag vor, was ich ändern
soll.“ Er sieht dabei nur das aktuelle Projekt.

**Woher die Zahlen kommen**

- **Beträge** stammen aus dem Kostenbuch in `~/.local/share/lpi/ledger/`. Das Gate
  notiert je Anfrage die Tokens und den vom Anbieter gemeldeten Betrag, ohne Inhalte.
  Der Agent kann es nur lesen. Es bleibt bei `lpi rm` und verschwindet mit
  `lpi uninstall`.
- **Ursachen** stammen aus den Pi-Sessions, also vom Agenten. Vor `lpi rm` sichert
  `lpi` daraus Kennzahlen mit kurzen Auszügen (Befehle, Dateinamen, erste Nachricht).
- Für Anfragen von vor der Einführung gilt, was Pi berechnet hat. Die Tokens je
  Inhalt sind geschätzt. Verbindlich ist die Abrechnung bei Arena und OpenRouter.

### Cache warm halten

Claude vergisst den Cache nach 5 Minuten Pause, danach wird der ganze Verlauf teuer
neu geschrieben. Deshalb schickt Pi die letzte Anfrage kurz vorher noch einmal (mit
1 Token Antwort), höchstens 30 Minuten lang. Kommst du in der Zeit nicht zurück, war
das umsonst. Bis dahin kostet es zusammen etwa ein Viertel eines Neuschreibens.
`lpi report` rechnet Kosten und Ersparnis gegeneinander.

`lpi` nimmt in Pausen 40 % Rückkehrwahrscheinlichkeit an (Pi selbst 15 %, was erst
bei sehr großem Kontext greift). `LPI_WARM_CHANCE=0.2 lpi` ändert den Wert,
`LPI_WARM_CHANCE=0 lpi` schaltet es in Pausen ab. `/session` zeigt in Pi die nächste
Entscheidung.

## So ist es isoliert

```
Host                      Pod (eigener Netzwerk-Namespace mit Firewall)
~/dev/projekt             ┌ gate: kennt den Key, setzt die Firewall
   │ git (nur Commits)    │   ▲ 127.0.0.1:4180
   ▼                      │   │
~/.local/share/lpi/… ─────┤ pi: Agent ohne Capabilities, Root read-only
                          └   → Internet offen, Heimnetz und Host gesperrt
```

- **Dateien:** Eingebunden sind nur der Arbeitsklon und ein Home-Volume pro Task.
- **Git:** Der Host führt kein `git` im Repo des Agenten aus, denn dessen Hooks und
  Konfiguration könnten Code starten. Änderungen kommen als Git-Bundle zurück.
- **Netz:** Private Netze, Link-Local, VPN-Bereiche (100.64.0.0/10) und das eigene
  IPv6-Präfix sind gesperrt. Ausnahme ist DNS (Port 53) beim eingetragenen Nameserver.
- **Keys:** Sie liegen nur im Gate-Container. Der Agent spricht mit dem Gate.
- **Kostenbuch:** Das Gate meldet, der Host schreibt, der Agent liest nur.
- **Fehlerfall:** Startet die Firewall nicht, startet auch der Agent nicht.

### Was nicht geschützt ist

- Der Agent kann alles, was er sieht, ins Internet senden, also auch deinen Quellcode.
- Er kann die Keys zwar nicht lesen, aber über das Gate Guthaben verbrauchen. Setze
  bei Arena und OpenRouter ein Budget.
- Übernommener Code läuft auf deinem Rechner mit deinen Rechten, sobald du ihn
  startest. `lpi apply` nennt Dateien, die besonders leicht Code ausführen.
- Container teilen sich den Kernel mit dem Host. Eine Kernel-Lücke könnte die Grenze
  durchbrechen, halte das System also aktuell.

## Aufbau

| Pfad | Zweck |
|---|---|
| `lpi` | Der Befehl auf dem Host |
| `config/` | Modelle, Pi-Einstellungen, Arbeitsregeln (`AGENTS.md`), Erweiterungen |
| `container/firewall.sh` | nftables-Regeln |
| `container/gate.mjs`, `usage.mjs` | Key-Gateway und Kostenbuch |
| `container/report.mjs` | Auswertung für `lpi report` |
| `container/doctor.sh` | Isolationsprüfung von innen |
| `tests/` | `run.sh` (Ablauf, Gate, Bericht), `firewall.sh` (echtes nftables) |

Nach Änderungen an `config/` oder `container/`: `lpi build`.

Pi-Einstellungen gelten pro Task und bleiben erhalten. `config/settings.json` ist
nur die Vorlage für neue Tasks.
