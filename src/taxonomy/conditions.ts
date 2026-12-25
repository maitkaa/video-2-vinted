import type { Condition } from "../types/listing.js";
import type { ListingLanguage } from "../types/locale.js";
import type { Labels } from "./categories.js";

/**
 * Vinted's five item conditions with their usual wording per domain language, plus extra synonyms
 * (any language) used to map free-text conditions deterministically.
 */
export const CONDITION_TAXONOMY: Record<Condition, { labels: Labels; synonyms: readonly string[] }> = {
  new_with_tags: {
    labels: { en: "New with tags", lt: "Naujas su etiketėmis", et: "Uus, sildiga", de: "Neu mit Etikett", fr: "Neuf avec étiquette", it: "Nuovo con cartellino", es: "Nuevo con etiquetas", pl: "Nowy z metką" },
    synonyms: ["nwt", "new with tag", "brand new with tags", "tags attached", "with tags", "bnwt", "neu mit etiketten", "neu mit preisschild", "neuf avec étiquettes", "nuovo con etichetta", "nuevo con etiqueta", "nowy z metkami", "naujas su etikete", "uus sildiga"],
  },
  new_without_tags: {
    labels: { en: "New without tags", lt: "Naujas be etikečių", et: "Uus, sildita", de: "Neu ohne Etikett", fr: "Neuf sans étiquette", it: "Nuovo senza cartellino", es: "Nuevo sin etiquetas", pl: "Nowy bez metki" },
    synonyms: ["nwot", "new", "brand new", "unworn", "unused", "never worn", "neu", "ungetragen", "neuf", "jamais porté", "nuovo", "mai indossato", "nuevo", "sin estrenar", "nowy", "nienoszony", "naujas", "nedėvėtas", "uus", "kandmata", "neu ohne etiketten", "neuf sans étiquettes", "nuevo sin etiqueta", "naujas be etikečių"],
  },
  very_good: {
    labels: { en: "Very good", lt: "Labai geras", et: "Väga hea", de: "Sehr gut", fr: "Très bon état", it: "Ottime condizioni", es: "Muy bueno", pl: "Bardzo dobry" },
    synonyms: ["like new", "excellent", "mint", "barely worn", "worn once", "wie neu", "sehr guter zustand", "comme neuf", "très bon", "tres bon", "ottimo", "come nuovo", "muy buen estado", "como nuevo", "jak nowy", "bardzo dobry stan", "kaip naujas", "nagu uus", "ottimo stato"],
  },
  good: {
    labels: { en: "Good", lt: "Geras", et: "Hea", de: "Gut", fr: "Bon état", it: "Buone condizioni", es: "Bueno", pl: "Dobry" },
    synonyms: ["good condition", "used", "gently used", "pre-owned", "guter zustand", "getragen", "bon", "porté", "buono", "buono stato", "usato", "buen estado", "usado", "dobry stan", "używany", "geros būklės", "dėvėtas", "heas korras", "kasutatud"],
  },
  satisfactory: {
    labels: { en: "Satisfactory", lt: "Patenkinamas", et: "Rahuldav", de: "Zufriedenstellend", fr: "Satisfaisant", it: "Discrete condizioni", es: "Satisfactorio", pl: "Zadowalający" },
    synonyms: ["fair", "worn", "well worn", "poor", "damaged", "heavily used", "signs of wear", "akzeptabel", "stark getragen", "état correct", "usé", "abîmé", "discreto", "rovinato", "aceptable", "desgastado", "zadowalajacy", "zniszczony", "nusidėvėjęs", "kulunud"],
  },
};

export function conditionLabel(condition: Condition, language: ListingLanguage): string {
  const labels = CONDITION_TAXONOMY[condition].labels;
  if (language === "en-GB") return labels["en-GB"] ?? labels.en;
  return labels[language] ?? labels.en;
}
