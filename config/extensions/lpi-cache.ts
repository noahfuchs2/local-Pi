// Hält den Prompt-Cache auch in Pausen warm. Pi rechnet dort nur mit 15 %
// Wahrscheinlichkeit, dass du weitermachst, und tut es deshalb erst ab sehr großem
// Kontext. Hier zählt LPI_WARM_CHANCE (0 bis 1, Standard 0.4; 0 = in Pausen nie).
// Ob es sich lohnt, zeigt "lpi report".
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const CHANCE = Number(process.env.LPI_WARM_CHANCE || 0.4);
const MINIMUM = 0.01; // $ erwartete Ersparnis je Auffrischung

export default function (pi: ExtensionAPI) {
  pi.on("cache_warming_decision", (event) => {
    // Während der Agent arbeitet (Wahrscheinlichkeit 1), entscheidet Pi selbst.
    if (event.continuationProbability >= 1 || !Number.isFinite(CHANCE)) return;
    return { action: CHANCE * event.missCost - event.warmCost >= MINIMUM ? "warm" : "stop" };
  });
}
