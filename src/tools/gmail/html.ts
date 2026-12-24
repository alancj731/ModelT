/** Turns the HTML of an email into plain text. */

// Names for the characters 160 to 255, in that order.
const LATIN_1 =
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr " +
  "deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest " +
  "Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml " +
  "ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
  "agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml " +
  "eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml";

const NAMED = new Map(
  Object.entries({
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    ndash: "–",
    mdash: "—",
    lsquo: "‘",
    rsquo: "’",
    ldquo: "“",
    rdquo: "”",
    hellip: "…",
    bull: "•",
    euro: "€",
    trade: "™",
    zwnj: "", // invisible, and newsletters use long rows of it as padding
  }),
);
for (const [i, name] of LATIN_1.split(" ").entries()) NAMED.set(name, String.fromCharCode(160 + i));

// Anyone can send an email, so these patterns must stay fast on broken HTML: an unclosed block runs to the
// end, and a tag never reaches past the next "<".
const IGNORED = /<!--[\s\S]*?(?:-->|$)|<(style|script|title)\b[\s\S]*?(?:<\/\1\s*>|$)/gi;
const TAG = /<(\/?)([a-z][\w:-]*)(?![\w:-])((?:[^"'<>]|"[^"<]*"|'[^'<]*')*)>/gi;
const BROKEN_TAG = /<[!?/a-z][^<>]*>/gi;
const HREF = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))/i;
const ENTITY = /&(?:#(\d{1,7})|#x([\da-f]{1,6})|([a-z][a-z\d]*));/gi;

const PARAGRAPHS = "p h1 h2 h3 h4 h5 h6".split(" ");
const BLOCKS = "article blockquote center dd div dt footer header hr li pre section table tr".split(" ");

/** Decodes each entity once, so `&amp;lt;` becomes `&lt;`. Unknown names stay as they are. */
export function decodeEntities(text: string): string {
  return text.replace(ENTITY, (all: string, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED.get(name) ?? all;
    const code = decimal ? Number(decimal) : Number.parseInt(hex ?? "", 16);
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code).toWellFormed() : "\ufffd";
  });
}

/** Keeps the line breaks between blocks, and puts the address of a link after its text. */
export function htmlToText(html: string): string {
  const source = html.replace(IGNORED, "");
  const lines: string[] = [];
  let line = "";
  let link: { address: string; text: string } | undefined;

  const write = (raw: string) => {
    const text = decodeEntities(raw.replace(BROKEN_TAG, ""));
    line += text;
    if (link) link.text += text;
  };
  const endLine = () => {
    lines.push(line.replace(/\s+/g, " ").trim());
    line = "";
  };
  const endBlock = () => {
    const text = line.trim();
    // A bullet waits for its text, as in <li><p>text.
    if (text && text !== "-") endLine();
    else line = text && "- ";
  };
  const endLink = () => {
    if (link && link.text.trim() !== link.address.replace(/^mailto:/i, "")) line += ` (${link.address})`;
    link = undefined;
  };

  let end = 0;
  for (const tag of source.matchAll(TAG)) {
    write(source.slice(end, tag.index));
    end = tag.index + tag[0].length;
    const [, slash, name = "", attributes = ""] = tag;
    const element = name.toLowerCase();
    if (element === "br") {
      endLine();
    } else if (element === "a") {
      endLink();
      const href = slash ? null : attributes.match(HREF);
      const address = decodeEntities(href?.[1] ?? href?.[2] ?? href?.[3] ?? "").trim();
      if (/^(https?|mailto|tel):/i.test(address)) link = { address, text: "" };
    } else if (element === "li" && !slash) {
      endBlock();
      line = "- ";
    } else if (element === "td" || element === "th") {
      line += " ";
    } else if (PARAGRAPHS.includes(element)) {
      endBlock();
      if (!line) lines.push("");
    } else if (BLOCKS.includes(element)) {
      endBlock();
    }
  }
  write(source.slice(end));
  endLink();
  endLine();
  const text = lines.join("\n");
  return text.replace(/\n{3,}/g, "\n\n").trim();
}
