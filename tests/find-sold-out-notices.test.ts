import assert from "node:assert/strict";
import test from "node:test";
import { soldOutSentences } from "../scripts/find-sold-out-notices.ts";

test("finds the sold-out sentence of a festival in each supported language", () => {
  for (const sentence of [
    "All tickets are sold out!",
    "Alle Festivaltickets sind restlos ausverkauft.",
    "Tous les billets sont épuisés.",
    "Le festival affiche complet.",
    "Todas las entradas están agotadas.",
    "Tutti i biglietti sono esauriti.",
    "Alle tickets zijn uitverkocht.",
    "Wszystkie bilety zostały wyprzedane.",
    "Kaikki liput on loppuunmyyty.",
    "Alla biljetter är slutsålda.",
    "Alle billetter er utsolgt.",
    "Všechny vstupenky jsou vyprodány.",
    "Todos os bilhetes estão esgotados.",
  ])
    assert.deepEqual(
      soldOutSentences(`<main><h2>Tickets</h2><p>${sentence}</p><p>Pass 199 €</p></main>`),
      [sentence],
    );
});

test("reads a sentence that is broken over several source lines", () => {
  const page = "<main><p>All tickets\n  are <b>sold\n out</b>.</p></main>";
  assert.deepEqual(soldOutSentences(page), ["All tickets are sold out."]);
});

test("keeps neighbours apart and skips tickets of one type and text that is never shown", () => {
  const page = `
    <ul><li>Festival pass 199 €</li><li>VIP camping sold out</li></ul>
    <p>All days are open.<br>Parking is sold out.</p>
    <script>"All tickets are sold out."</script>
    <template><p>All tickets are sold out.</p></template>
    <p hidden>All tickets are sold out.</p>`;
  assert.deepEqual(soldOutSentences(page), []);
});
