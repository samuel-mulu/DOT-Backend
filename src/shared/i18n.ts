// The English text is the key. words.ts holds [Amharic, Tigrinya] for it. A missing word is shown in English.
export const LANGS = [['en', 'English'], ['am', 'አማርኛ'], ['ti', 'ትግርኛ']] as const;
export type Lang = (typeof LANGS)[number][0];
export type Words = Record<string, readonly [am: string, ti: string]>;
export type Values = Record<string, string | number | null | undefined>;

const pick = (words: Words, lang: Lang, key: string) => (lang === 'en' ? key : (words[key]?.[lang === 'am' ? 0 : 1] ?? key));
const fill = (text: string, values?: Values) => (values ? text.replace(/\{(\w+)\}/g, (all, name: string) => (name in values ? String(values[name] ?? '') : all)) : text);

export const translate = (words: Words, lang: Lang, key: string, values?: Values) => fill(pick(words, lang, key), values);

// For finished English sentences, such as error messages of the API: finds the text they were made from.
type Pattern = { key: string; test: RegExp; names: string[] };
const patterns = new WeakMap<Words, Pattern[]>();
function patternsOf(words: Words) {
  let list = patterns.get(words);
  if (!list) {
    list = Object.keys(words).filter((key) => key.includes('{')).map((key) => {
      const names: string[] = [];
      const source = key.split(/(\{\w+\})/).map((part) => {
        if (!/^\{\w+\}$/.test(part)) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        names.push(part.slice(1, -1));
        return '(.+?)';
      }).join('');
      return { key, test: new RegExp(`^${source}$`), names };
    // The pattern with the most fixed text is the most exact one.
    }).sort((a, b) => b.key.replace(/\{\w+\}/g, '').length - a.key.replace(/\{\w+\}/g, '').length);
    patterns.set(words, list);
  }
  return list;
}
// Only texts of more than one sentence may match across a full stop.
function fromPattern(words: Words, lang: Lang, message: string, sentences: boolean) {
  for (const { key, test, names } of patternsOf(words)) {
    if (sentences !== /\. ./.test(key) || !/[A-Za-z]{3}/.test(key.replace(/\{\w+\}/g, ''))) continue;
    const match = test.exec(message);
    if (match) return fill(pick(words, lang, key), Object.fromEntries(names.map((name, i) => [name, match[i + 1]])));
  }
  return null;
}
export function translateMessage(words: Words, lang: Lang, message: string): string {
  if (lang === 'en' || !message) return message;
  if (words[message]) return pick(words, lang, message);
  const whole = fromPattern(words, lang, message, true);
  if (whole) return whole;
  const parts = message.split(/(?<=\.) |(?<=[^.])\. /);
  if (parts.length > 1) return parts.map((p) => translateMessage(words, lang, p)).join(parts[0]!.endsWith('.') ? ' ' : '. ');
  return fromPattern(words, lang, message, false) ?? message;
}
