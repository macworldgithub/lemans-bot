/** The client's food menu: finds what a caller is asking about and formats it compactly. */
import type { MenuFile, MenuItem } from './schema.js';
import { words } from './text.js';

const FOOD_WORDS =
  /\b(food|foods|eat|eating|hungry|menu|meal|meals|lunch|dinner|snack|snacks|pizza|pizzas|burger|burgers|chips|fries|nuggets|hot ?dog|arancini|cauliflower|focaccia|fish|kitchen|vegan|vegetarian|veggie|vego|halal|gluten|coeliac|celiac|gf|dairy|last orders?|order food|cafe|restaurant)\b/;

/** Dish names that mean food on their own (unlike "special", "house" or "loaded"). */
const DISH_WORDS = /\b(margherita|hawaiian|pepperoni|capricciosa|meatlovers|meat lovers|mexicana|herbivore|nuggets|boneless chicken|cauliflower bites|loaded fries|hot dog|fish and chips|garlic bread|focaccia)\b/;

const CATEGORY_WORDS: [RegExp, string][] = [
  [/\bpizzas?\b/, 'Pizzas'],
  [/\bburgers?\b/, 'Burgers'],
  [/\bkids? (meals?|menu|food)\b|\bkids'? meals?\b|\bchildrens? (meals?|menu)\b|\bfor the kids to eat\b/, 'Kids Meals'],
  [/\b(favourites|sides|share plates?|snacks)\b/, 'Favourites'],
];

const DIET_WORDS: [RegExp, string][] = [
  [/\bvegan\b/, 'vegan'],
  [/\b(vegetarian|veggie|vego|no meat|meat ?free)\b/, 'vegetarian'],
  [/\bhalal\b/, 'halal'],
];

/** Words that identify one item (generic words like "pizza" or "chips" do not). */
const GENERIC = new Set(['pizza', 'burger', 'the', 'small', 'large', 'kids', 'and', 'with', 'a', 'of', 'chips', 'balls', 'bites', 'on', 'you', 're', 'not']);

export interface MenuMatch {
  items: MenuItem[];
  categories: string[];
  diets: string[];
  gluten: boolean;
}

function money(n: number): string {
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

export class Menu {
  private readonly keys: { item: MenuItem; phrase: string; unique: string[] }[];

  constructor(readonly file: MenuFile) {
    const distinct = file.items.map((item) => {
      const d = words(item.name).filter((w) => !GENERIC.has(w));
      return d.length ? d : words(item.name);
    });
    const owners = new Map<string, number>();
    for (const ws of distinct) for (const w of new Set(ws)) owners.set(w, (owners.get(w) ?? 0) + 1);
    this.keys = file.items.map((item, i) => ({
      item,
      phrase: distinct[i].join(' '),
      // A word that names exactly one item ("nuggets", "pepperoni") is enough on its own.
      unique: distinct[i].filter((w) => owners.get(w) === 1 && w.length > 3),
    }));
  }

  /** What the caller asks about, or undefined when it is not a food question. */
  match(text: string): MenuMatch | undefined {
    const t = ` ${words(text).join(' ')} `;
    if (!FOOD_WORDS.test(t) && !DISH_WORDS.test(t)) return undefined;
    const items = this.keys
      .filter((k) => t.includes(` ${k.phrase} `) || k.unique.some((w) => t.includes(` ${w} `)))
      .map((k) => k.item);
    // "Vegetarian" is also a pizza name; only treat it as that item when "pizza" is said with it.
    const byItem = items.filter((i) => !(i.name === 'Vegetarian' && !/\bvegetarian pizzas?\b/.test(t)));
    return {
      items: byItem,
      categories: CATEGORY_WORDS.filter(([re]) => re.test(t)).map(([, c]) => c),
      diets: DIET_WORDS.filter(([re]) => re.test(t)).map(([, d]) => d),
      gluten: /\b(gluten|coeliac|celiac|gf)\b/.test(t),
    };
  }

  private describe(item: MenuItem, withDetails: boolean): string {
    const extra = [withDetails ? item.description : undefined, item.dietary.join(', ') || undefined, ...item.notes].filter(Boolean);
    return `${item.name} ${money(item.price)}${extra.length ? ` (${extra.join('; ')})` : ''}`;
  }

  private notesFor(categories: string[]): string[] {
    return this.file.notes
      .filter((n) => n.appliesTo !== 'Menu legend' && (categories.includes(n.appliesTo) || n.appliesTo === 'Menu-wide' || n.appliesTo === 'Ordering'))
      .map((n) => `${n.appliesTo === 'Menu-wide' || n.appliesTo === 'Ordering' ? '' : `${n.appliesTo} `}${n.item.toLowerCase()}: ${n.details}`.trim());
  }

  private categorySummary(category: string): string {
    const items = this.file.items.filter((i) => i.category === category);
    const prices = items.map((i) => i.price);
    const range = Math.min(...prices) === Math.max(...prices) ? money(prices[0]) : `${money(Math.min(...prices))} to ${money(Math.max(...prices))}`;
    return `${category} ${range}: ${items.map((i) => i.name).join(', ')}`;
  }

  /** A compact menu note for the matched question. */
  context(m: MenuMatch): string {
    const lines: string[] = [];
    if (m.items.length) {
      lines.push(...m.items.map((i) => `${i.category}: ${this.describe(i, true)}`));
    }
    for (const c of m.categories) {
      if (m.items.some((i) => i.category === c)) continue;
      const items = this.file.items.filter((i) => i.category === c && (!m.diets.length || m.diets.some((d) => i.dietary.includes(d))));
      lines.push(`${c}: ${items.map((i) => this.describe(i, items.length <= 6)).join('; ')}`);
    }
    if (m.diets.length && !m.categories.length && !m.items.length) {
      for (const d of m.diets) {
        const items = this.file.items.filter((i) => i.dietary.includes(d));
        lines.push(`Marked ${d} on the menu: ${items.map((i) => `${i.name} (${i.category.toLowerCase()}) ${money(i.price)}`).join('; ')}`);
      }
    }
    if (!lines.length) {
      lines.push(...[...new Set(this.file.items.map((i) => i.category))].map((c) => this.categorySummary(c)));
    }
    const categories = m.categories.length ? m.categories : [...new Set((m.items.length ? m.items : this.file.items).map((i) => i.category))];
    const notes = this.notesFor(categories);
    if (m.gluten && !notes.some((n) => /gluten/i.test(n))) notes.unshift('Gluten-free option: available on pizzas and burgers; extra $3.');
    return [`Food menu (prices in dollars):`, ...lines.map((l) => `- ${l}`), ...(notes.length ? [`- Notes: ${notes.join(' ')}`] : [])].join('\n');
  }
}
