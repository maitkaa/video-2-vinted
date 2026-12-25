import type { ListingLanguage } from "../types/locale.js";

/**
 * Built-in, offline category taxonomy for drafting Vinted listings.
 *
 * HONESTY NOTE: this is a best-effort tree modelled on how Vinted's catalog is commonly organised
 * (department › group › type). Vinted's real catalog ids are not public or stable, so entries are keyed by
 * stable internal slugs (e.g. "women/clothing/dresses"), never by made-up numeric ids. Labels are the usual
 * wording in each domain's language; always double-check the category in Vinted's own picker.
 */

/** Per-language label. `en` is US English (vinted.com); `en-GB` overrides it where UK wording differs. */
export type Labels = { en: string } & Partial<Record<Exclude<ListingLanguage, "en">, string>>;

export interface Segment {
  labels: Labels;
  /** Extra match terms in any language (singulars, colloquial names, sub-types). */
  synonyms?: readonly string[];
}

const L = (en: string, lt: string, et: string, de: string, fr: string, it: string, es: string, pl: string, enGB?: string): Labels => ({
  en,
  ...(enGB ? { "en-GB": enGB } : {}),
  lt,
  et,
  de,
  fr,
  it,
  es,
  pl,
});

/** Path segments, shared between departments (e.g. "jeans" is used under women and men). */
export const SEGMENTS = {
  // departments
  women: { labels: L("Women", "Moterims", "Naised", "Damen", "Femmes", "Donna", "Mujer", "Kobiety"), synonyms: ["woman", "womens", "ladies", "female", "moteriški", "moteriskas", "naiste", "frauen", "femme", "donne", "mujeres", "damski", "damskie", "damska"] },
  men: { labels: L("Men", "Vyrams", "Mehed", "Herren", "Hommes", "Uomo", "Hombre", "Mężczyźni"), synonyms: ["man", "mens", "male", "vyriški", "vyriskas", "meeste", "männer", "homme", "uomini", "hombres", "męski", "męskie", "meska"] },
  kids: { labels: L("Kids", "Vaikams", "Lapsed", "Kinder", "Enfants", "Bambini", "Niños", "Dzieci"), synonyms: ["kid", "children", "child", "childrens", "vaikiški", "laste", "kind", "enfant", "bambino", "niño", "nino", "dziecięce", "dzieciece", "baby"] },
  home: { labels: L("Home", "Namams", "Kodu", "Zuhause", "Maison", "Casa", "Hogar", "Dom"), synonyms: ["household", "interior", "wohnen", "haushalt", "maison deco", "arredamento"] },
  entertainment: { labels: L("Entertainment", "Pramogos", "Meelelahutus", "Unterhaltung", "Divertissement", "Intrattenimento", "Entretenimiento", "Rozrywka"), synonyms: ["media", "hobby", "leisure"] },

  // groups
  clothing: { labels: L("Clothing", "Drabužiai", "Riided", "Kleidung", "Vêtements", "Abbigliamento", "Ropa", "Ubrania"), synonyms: ["clothes", "apparel", "garment", "bekleidung", "odzież", "odziez", "rõivad"] },
  shoes: { labels: L("Shoes", "Avalynė", "Jalanõud", "Schuhe", "Chaussures", "Scarpe", "Zapatos", "Obuwie"), synonyms: ["shoe", "footwear", "batai", "kingad", "schuh", "chaussure", "scarpa", "zapato", "buty", "calzado"] },
  bags: { labels: L("Bags", "Krepšiai", "Kotid", "Taschen", "Sacs", "Borse", "Bolsos", "Torby"), synonyms: ["bag", "tasche", "sac", "borsa", "bolso", "torba"] },
  accessories: { labels: L("Accessories", "Aksesuarai", "Aksessuaarid", "Accessoires", "Accessoires", "Accessori", "Accesorios", "Akcesoria"), synonyms: ["accessory", "zubehör"] },
  girls: { labels: L("Girls' clothing", "Mergaičių drabužiai", "Tüdrukute riided", "Mädchenbekleidung", "Vêtements fille", "Abbigliamento bambina", "Ropa de niña", "Ubrania dla dziewczynek"), synonyms: ["girl", "girls", "mergaitėms", "tüdrukud", "mädchen", "fille", "bambina", "niña", "dziewczynka", "dziewczęce"] },
  boys: { labels: L("Boys' clothing", "Berniukų drabužiai", "Poiste riided", "Jungenbekleidung", "Vêtements garçon", "Abbigliamento bambino", "Ropa de niño", "Ubrania dla chłopców"), synonyms: ["boy", "boys", "berniukams", "poisid", "jungen", "garçon", "garcon", "chłopiec", "chłopięce"] },
  baby: { labels: L("Baby clothing", "Kūdikių drabužiai", "Beebiriided", "Babykleidung", "Vêtements bébé", "Abbigliamento neonato", "Ropa de bebé", "Ubranka niemowlęce"), synonyms: ["baby clothes", "infant", "newborn", "bodysuit", "romper", "onesie", "kūdikiams", "beebi", "bébé", "neonato", "bebé", "niemowlę", "niemowlak"] },
  toys: { labels: L("Toys", "Žaislai", "Mänguasjad", "Spielzeug", "Jouets", "Giocattoli", "Juguetes", "Zabawki"), synonyms: ["toy", "lego", "building toys", "building blocks", "doll", "puzzle", "plush", "teddy", "spielzeuge", "jouet", "giocattolo", "juguete", "zabawka", "klocki", "žaislas", "mänguasi"] },
  kitchen: { labels: L("Kitchen", "Virtuvė", "Köök", "Küche", "Cuisine", "Cucina", "Cocina", "Kuchnia"), synonyms: ["kitchenware", "cookware", "tableware", "mug", "cup", "plate", "pan", "pot", "geschirr", "vaisselle"] },
  decor: { labels: L("Decor", "Dekoras", "Sisustus", "Deko", "Décoration", "Decorazioni", "Decoración", "Dekoracje"), synonyms: ["decoration", "home decor", "vase", "candle", "frame", "lamp", "dekoration", "déco", "deco", "decorazione", "dekoracja"] },
  textiles: { labels: L("Home textiles", "Namų tekstilė", "Kodutekstiil", "Heimtextilien", "Linge de maison", "Tessili per la casa", "Textiles para el hogar", "Tekstylia domowe"), synonyms: ["textile", "bedding", "blanket", "cushion", "towel", "curtain", "bettwäsche", "decke", "couverture", "coussin", "pościel", "koc"] },
  books: { labels: L("Books", "Knygos", "Raamatud", "Bücher", "Livres", "Libri", "Libros", "Książki"), synonyms: ["book", "novel", "paperback", "hardcover", "buch", "livre", "libro", "książka", "knyga", "raamat"] },
  games: { labels: L("Video games & consoles", "Vaizdo žaidimai ir konsolės", "Videomängud ja konsoolid", "Videospiele & Konsolen", "Jeux vidéo et consoles", "Videogiochi e console", "Videojuegos y consolas", "Gry wideo i konsole"), synonyms: ["video game", "video games", "console", "playstation", "xbox", "nintendo", "switch", "ps4", "ps5", "videospiel", "jeu vidéo", "videogioco", "videojuego", "gra"] },

  // clothing types
  dresses: { labels: L("Dresses", "Suknelės", "Kleidid", "Kleider", "Robes", "Abiti", "Vestidos", "Sukienki"), synonyms: ["dress", "midi dress", "maxi dress", "mini dress", "sundress", "kleid", "robe", "vestito", "abito", "vestido", "sukienka", "suknelė", "kleit"] },
  tops: { labels: L("Tops & T-shirts", "Palaidinės ir marškinėliai", "Topid ja T-särgid", "Tops & T-Shirts", "Hauts & t-shirts", "Top e t-shirt", "Tops y camisetas", "Topy i koszulki"), synonyms: ["top", "t-shirt", "t shirt", "tshirt", "tee", "blouse", "tank top", "crop top", "bluse", "oberteil", "haut", "blusa", "camiseta", "bluzka", "koszulka", "palaidinė", "pluus"] },
  tshirts: { labels: L("T-shirts", "Marškinėliai", "T-särgid", "T-Shirts", "T-shirts", "T-shirt", "Camisetas", "T-shirty"), synonyms: ["t-shirt", "t shirt", "tshirt", "tee", "polo", "polo shirt", "tank top", "koszulka", "camiseta", "maglietta"] },
  shirts: { labels: L("Shirts", "Marškiniai", "Särgid", "Hemden", "Chemises", "Camicie", "Camisas", "Koszule"), synonyms: ["shirt", "button down", "button-down", "flannel shirt", "hemd", "chemise", "camicia", "camisa", "koszula", "marškiniai", "särk"] },
  jumpers: { labels: L("Sweaters", "Megztiniai", "Kampsunid", "Pullover & Strickjacken", "Pulls & gilets", "Maglioni e cardigan", "Jerséis y chaquetas de punto", "Swetry", "Jumpers & sweaters"), synonyms: ["jumper", "sweater", "pullover", "knit", "knitwear", "cardigan", "pull", "gilet", "strickjacke", "maglione", "jersey", "sweter", "kardigan", "megztinis", "kampsun"] },
  hoodies: { labels: L("Hoodies & sweatshirts", "Džemperiai", "Pusad", "Hoodies & Sweatshirts", "Sweats & sweats à capuche", "Felpe", "Sudaderas", "Bluzy"), synonyms: ["hoodie", "hoody", "sweatshirt", "crewneck", "kapuzenpullover", "sweat", "sweat à capuche", "felpa", "sudadera", "bluza", "džemperis", "pusa", "dressipluus"] },
  outerwear: { labels: L("Outerwear", "Paltai ir striukės", "Joped ja mantlid", "Jacken & Mäntel", "Manteaux & vestes", "Cappotti e giacche", "Abrigos y chaquetas", "Kurtki i płaszcze", "Coats & jackets"), synonyms: ["coat", "coats", "jacket", "jackets", "parka", "puffer", "down jacket", "fleece", "fleece jacket", "blazer", "raincoat", "windbreaker", "jacke", "mantel", "veste", "manteau", "doudoune", "giacca", "cappotto", "chaqueta", "abrigo", "kurtka", "płaszcz", "striukė", "paltas", "jope", "mantel"] },
  jeans: { labels: L("Jeans", "Džinsai", "Teksad", "Jeans", "Jeans", "Jeans", "Vaqueros", "Jeansy"), synonyms: ["jean", "denim", "skinny jeans", "straight jeans", "mom jeans", "jeanshose", "vaquero", "dżinsy", "džinsai", "teksapüksid"] },
  trousers: { labels: L("Pants", "Kelnės", "Püksid", "Hosen", "Pantalons", "Pantaloni", "Pantalones", "Spodnie", "Trousers"), synonyms: ["trouser", "pant", "chinos", "chino", "leggings", "joggers", "sweatpants", "cargo pants", "hose", "pantalon", "pantalone", "pantalón", "spodnie", "kelnės", "püksid"] },
  skirts: { labels: L("Skirts", "Sijonai", "Seelikud", "Röcke", "Jupes", "Gonne", "Faldas", "Spódnice"), synonyms: ["skirt", "mini skirt", "midi skirt", "rock", "jupe", "gonna", "falda", "spódnica", "sijonas", "seelik"] },
  shorts: { labels: L("Shorts", "Šortai", "Lühikesed püksid", "Shorts", "Shorts", "Pantaloncini", "Pantalones cortos", "Szorty"), synonyms: ["short", "bermuda", "kurze hose", "pantaloncino", "spodenki", "šortai", "lühikesed"] },
  activewear: { labels: L("Activewear", "Sportinė apranga", "Spordiriided", "Sportbekleidung", "Vêtements de sport", "Abbigliamento sportivo", "Ropa deportiva", "Odzież sportowa", "Sportswear"), synonyms: ["sportswear", "sports bra", "gym", "running", "tracksuit", "sport", "trainingsanzug", "survêtement", "tuta", "chándal", "dres"] },
  swimwear: { labels: L("Swimwear", "Maudymosi kostiumėliai", "Ujumisriided", "Bademode", "Maillots de bain", "Costumi da bagno", "Bañadores", "Stroje kąpielowe"), synonyms: ["swimsuit", "bikini", "swim shorts", "bathing suit", "badeanzug", "maillot", "costume da bagno", "bañador", "strój kąpielowy", "kostium kąpielowy"] },
  suits: { labels: L("Suits & blazers", "Kostiumai", "Ülikonnad", "Anzüge & Sakkos", "Costumes & blazers", "Completi e blazer", "Trajes y americanas", "Garnitury i marynarki"), synonyms: ["suit", "blazer", "tuxedo", "anzug", "sakko", "costume", "completo", "traje", "americana", "garnitur", "marynarka", "kostiumas", "ülikond"] },

  // shoe types
  trainers: { labels: L("Sneakers", "Sportbačiai", "Tossud", "Sneaker", "Baskets", "Sneakers", "Zapatillas", "Sneakersy", "Trainers"), synonyms: ["sneaker", "trainer", "running shoes", "sport shoes", "turnschuhe", "turnschuh", "basket", "tennis", "scarpe da ginnastica", "zapatillas deportivas", "deportivas", "buty sportowe", "adidasy", "sportbačiai", "botasai", "tossud", "air max", "air force"] },
  boots: { labels: L("Boots", "Aulinukai", "Saapad", "Stiefel", "Bottes", "Stivali", "Botas", "Kozaki", "Boots"), synonyms: ["boot", "ankle boots", "chelsea boots", "stiefelette", "stiefeletten", "bottine", "bottines", "stivaletti", "botines", "botki", "kozaki", "batai", "saabas"] },
  heels: { labels: L("Heels", "Aukštakulniai", "Kõrge kontsaga kingad", "High Heels", "Talons", "Scarpe col tacco", "Tacones", "Szpilki"), synonyms: ["heel", "high heels", "pumps", "stilettos", "court shoes", "absatzschuhe", "pumps", "escarpins", "décolleté", "zapatos de tacón", "czółenka", "szpilki"] },
  flats: { labels: L("Flats", "Balerinos", "Balletkingad", "Ballerinas", "Ballerines", "Ballerine", "Bailarinas", "Baleriny", "Flat shoes"), synonyms: ["flat", "ballet flats", "loafers", "loafer", "moccasins", "slipper", "ballerina", "mocassins", "mocassini", "mocasines", "mokasyny"] },
  sandals: { labels: L("Sandals", "Basutės", "Sandaalid", "Sandalen", "Sandales", "Sandali", "Sandalias", "Sandały"), synonyms: ["sandal", "flip flops", "slides", "sliders", "sandale", "sandalo", "sandalia", "sandał", "klapki", "japonki", "šlepetės"] },
  formal: { labels: L("Formal shoes", "Klasikiniai batai", "Pidulikud kingad", "Business-Schuhe", "Chaussures habillées", "Scarpe eleganti", "Zapatos de vestir", "Buty wizytowe"), synonyms: ["dress shoes", "oxford", "oxfords", "derby", "brogues", "lederschuhe", "anzugschuhe", "richelieus", "scarpe classiche", "zapatos formales", "półbuty"] },

  // bag types
  handbags: { labels: L("Handbags", "Rankinės", "Käekotid", "Handtaschen", "Sacs à main", "Borse a mano", "Bolsos de mano", "Torebki"), synonyms: ["handbag", "tote", "tote bag", "shopper", "purse", "handtasche", "sac à main", "borsa a mano", "bolso de mano", "torebka", "rankinė", "käekott"] },
  crossbody: { labels: L("Crossbody bags", "Per petį nešiojamos rankinės", "Õlakotid", "Umhängetaschen", "Sacs bandoulière", "Borse a tracolla", "Bolsos bandolera", "Listonoszki"), synonyms: ["crossbody", "cross body", "shoulder bag", "messenger bag", "umhängetasche", "sac bandoulière", "borsa a tracolla", "bandolera", "listonoszka", "torba na ramię"] },
  backpacks: { labels: L("Backpacks", "Kuprinės", "Seljakotid", "Rucksäcke", "Sacs à dos", "Zaini", "Mochilas", "Plecaki"), synonyms: ["backpack", "rucksack", "daypack", "sac à dos", "zaino", "mochila", "plecak", "kuprinė", "seljakott"] },

  // accessory types
  jewellery: { labels: L("Jewelry", "Papuošalai", "Ehted", "Schmuck", "Bijoux", "Gioielli", "Joyería", "Biżuteria", "Jewellery"), synonyms: ["necklace", "ring", "earrings", "bracelet", "pendant", "kette", "ohrringe", "armband", "collier", "bague", "boucles d'oreilles", "collana", "anello", "orecchini", "collar", "anillo", "pendientes", "naszyjnik", "pierścionek", "kolczyki", "bransoletka"] },
  scarves: { labels: L("Scarves", "Šalikai", "Sallid", "Schals & Tücher", "Écharpes & foulards", "Sciarpe", "Bufandas", "Szaliki i chusty"), synonyms: ["scarf", "shawl", "schal", "tuch", "écharpe", "foulard", "sciarpa", "bufanda", "pañuelo", "szalik", "chusta", "šalikas", "sall"] },
  hats: { labels: L("Hats & caps", "Kepurės", "Mütsid", "Hüte & Mützen", "Chapeaux & casquettes", "Cappelli", "Sombreros y gorras", "Czapki i kapelusze"), synonyms: ["hat", "cap", "beanie", "baseball cap", "bucket hat", "mütze", "hut", "kappe", "chapeau", "casquette", "bonnet", "cappello", "berretto", "sombrero", "gorra", "czapka", "kapelusz", "kepurė", "müts"] },
  belts: { labels: L("Belts", "Diržai", "Vööd", "Gürtel", "Ceintures", "Cinture", "Cinturones", "Paski"), synonyms: ["belt", "gürtel", "ceinture", "cintura", "cinturón", "pasek", "diržas", "vöö"] },
  watches: { labels: L("Watches", "Laikrodžiai", "Kellad", "Uhren", "Montres", "Orologi", "Relojes", "Zegarki"), synonyms: ["watch", "wristwatch", "smartwatch", "uhr", "armbanduhr", "montre", "orologio", "reloj", "zegarek", "laikrodis", "kell"] },
} as const satisfies Record<string, Segment>;

export type SegmentKey = keyof typeof SEGMENTS;

/** Category tree as paths of segment keys. Every prefix of a path is itself a category entry. */
const TREE: ReadonlyArray<readonly SegmentKey[]> = [
  ["women", "clothing", "dresses"],
  ["women", "clothing", "tops"],
  ["women", "clothing", "jumpers"],
  ["women", "clothing", "hoodies"],
  ["women", "clothing", "outerwear"],
  ["women", "clothing", "jeans"],
  ["women", "clothing", "trousers"],
  ["women", "clothing", "skirts"],
  ["women", "clothing", "shorts"],
  ["women", "clothing", "activewear"],
  ["women", "clothing", "swimwear"],
  ["women", "shoes", "trainers"],
  ["women", "shoes", "boots"],
  ["women", "shoes", "heels"],
  ["women", "shoes", "flats"],
  ["women", "shoes", "sandals"],
  ["women", "bags", "handbags"],
  ["women", "bags", "crossbody"],
  ["women", "bags", "backpacks"],
  ["women", "accessories", "jewellery"],
  ["women", "accessories", "scarves"],
  ["women", "accessories", "hats"],
  ["women", "accessories", "belts"],
  ["women", "accessories", "watches"],
  ["men", "clothing", "tshirts"],
  ["men", "clothing", "shirts"],
  ["men", "clothing", "jumpers"],
  ["men", "clothing", "hoodies"],
  ["men", "clothing", "outerwear"],
  ["men", "clothing", "jeans"],
  ["men", "clothing", "trousers"],
  ["men", "clothing", "shorts"],
  ["men", "clothing", "suits"],
  ["men", "clothing", "activewear"],
  ["men", "clothing", "swimwear"],
  ["men", "shoes", "trainers"],
  ["men", "shoes", "boots"],
  ["men", "shoes", "formal"],
  ["men", "shoes", "sandals"],
  ["men", "bags", "backpacks"],
  ["men", "bags", "crossbody"],
  ["men", "accessories", "watches"],
  ["men", "accessories", "hats"],
  ["men", "accessories", "belts"],
  ["men", "accessories", "scarves"],
  ["kids", "girls"],
  ["kids", "boys"],
  ["kids", "baby"],
  ["kids", "shoes"],
  ["kids", "toys"],
  ["home", "kitchen"],
  ["home", "decor"],
  ["home", "textiles"],
  ["entertainment", "books"],
  ["entertainment", "games"],
];

export interface CategoryEntry {
  /** Stable internal key, e.g. "women/clothing/dresses" (NOT a Vinted catalog id). */
  key: string;
  segments: readonly SegmentKey[];
  depth: number;
}

function buildEntries(): CategoryEntry[] {
  const seen = new Set<string>();
  const out: CategoryEntry[] = [];
  for (const path of TREE) {
    for (let d = 1; d <= path.length; d++) {
      const segments = path.slice(0, d);
      const key = segments.join("/");
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, segments, depth: d });
    }
  }
  return out;
}

/** All category entries (departments, groups and leaves) in tree order. */
export const CATEGORY_ENTRIES: readonly CategoryEntry[] = buildEntries();
const BY_KEY = new Map(CATEGORY_ENTRIES.map((e) => [e.key, e]));

export function getCategory(key: string): CategoryEntry | undefined {
  return BY_KEY.get(key);
}

export function segmentLabel(seg: SegmentKey, language: ListingLanguage): string {
  const labels: Labels = SEGMENTS[seg].labels;
  if (language === "en-GB") return labels["en-GB"] ?? labels.en;
  return labels[language] ?? labels.en;
}

/** Localized path segments, e.g. ["Damen", "Kleidung", "Kleider"]. */
export function categoryPath(key: string, language: ListingLanguage): string[] {
  const entry = BY_KEY.get(key);
  return entry ? entry.segments.map((s) => segmentLabel(s, language)) : [];
}

/** Localized path label, e.g. "Damen > Kleidung > Kleider". */
export function categoryLabel(key: string, language: ListingLanguage): string {
  return categoryPath(key, language).join(" > ");
}

/** Leaf categories (deepest entries of the tree), the ones worth suggesting in pickers. */
export function leafCategories(): CategoryEntry[] {
  return CATEGORY_ENTRIES.filter((e) => !CATEGORY_ENTRIES.some((o) => o.depth === e.depth + 1 && o.key.startsWith(`${e.key}/`)));
}
