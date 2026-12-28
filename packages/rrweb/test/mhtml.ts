/**
 * Reads the MHTML that Chrome's `Page.captureSnapshot` returns, for
 * `assertDomSnapshot`: decodes each part and points its links at the other
 * parts by the names `rename` gives them.
 */
export type MhtmlAsset = { filename: string; content: string };

type Part = {
  location?: string;
  id?: string;
  type?: string;
  body: string;
};

type Resolve = (link: string, base?: string) => string;

const CSS_URL = /url\(['"]?(?!["']?data)(.+?)['"]?\)/g;
// a comment, or a start tag (attributes may hold a `>` in quotes), with the
// content when it is a <style>
const HTML_TOKEN =
  /<!--[\s\S]*?-->|<([a-zA-Z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>((?<=<style\b[^<]*>)[\s\S]*?(?=<\/style))?/gi;
const ATTRIBUTE = /([^\s=/"'>]+)=("[^"]*"|'[^']*'|[^\s>]+)/g;

function decodeBody(encoding: string, body: string): string {
  if (encoding === 'base64') {
    return Buffer.from(body, 'base64').toString();
  }
  if (['', '7bit', '8bit', 'binary'].includes(encoding)) {
    return body;
  }
  if (encoding !== 'quoted-printable') {
    throw new Error(`unknown MHTML encoding: ${encoding}`);
  }
  const bytes = body
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-F]{2})/g, (_, hex: string) =>
      String.fromCharCode(parseInt(hex, 16)),
    );
  // one char per byte until here, so that multi-byte characters join up
  return Buffer.from(bytes, 'latin1').toString();
}

function parsePart(raw: string): Part {
  const text = raw.replace(/^[\r\n]+/, '');
  const end = text.search(/\r?\n\r?\n/);
  const headers = new Map(
    text
      .slice(0, end)
      .split(/\r?\n/)
      .map((line) => {
        const [name, value] = line.split(': ');
        return [name.toLowerCase(), value];
      }),
  );
  return {
    location: headers.get('content-location'),
    // without the angle brackets
    id: headers.get('content-id')?.slice(1, -1),
    type: headers.get('content-type'),
    body: decodeBody(
      (headers.get('content-transfer-encoding') || '').toLowerCase(),
      text.slice(end).replace(/^[\r\n]+/, ''),
    ),
  };
}

function rewriteCss(css: string, resolve: Resolve, quote?: string): string {
  return css.replace(CSS_URL, (whole, match: string) => {
    let link = match.startsWith('//') ? `http:${match}` : match;
    if (link.startsWith('&quot;') && link.indexOf('&quot;', 1) !== -1) {
      link = link.slice(6, -6);
    }
    try {
      const mapped = resolve(link);
      return `url(${quote || "'"}${mapped}${quote || "'"})`;
    } catch (e) {
      return whole;
    }
  });
}

function isLink(tag: string, attribute: string): boolean {
  switch (attribute) {
    case 'src':
    case 'srcset':
      return true;
    case 'href':
      return ['link', 'image', 'base'].includes(tag);
    case 'xlink:href':
      return ['image', 'use'].includes(tag);
    default:
      return false;
  }
}

function rewriteHtml(
  html: string,
  names: Map<string, string>,
  location?: string,
  // in an SVG document every `href` is a link
  svg = false,
): string {
  let base = location;
  const css: Resolve = (link) => {
    const url = new URL(link, base).toString();
    return names.get(url) || url;
  };
  const attributeLink = (link: string) => {
    let url = link;
    let hash = '';
    try {
      const parsed = new URL(link, base);
      hash = parsed.hash;
      parsed.hash = '';
      url = parsed.toString();
    } catch (e) {
      // not a URL: keep it
    }
    return { url, hash };
  };

  const rewriteAttributes = (tag: string, attributes: string) =>
    attributes.replace(ATTRIBUTE, (whole, rawName: string, quoted: string) => {
      const name = rawName.toLowerCase();
      const svgHref = svg && (name === 'href' || name === 'xlink:href');
      if (name !== 'style' && !svgHref && !isLink(tag, name)) return whole;
      const quote = /^["']/.test(quoted) ? quoted[0] : '';
      const value = quote ? quoted.slice(1, -1) : quoted;
      let result: string;
      if (name === 'style') {
        result = rewriteCss(value, css, '&quot;');
      } else if (tag === 'base') {
        base = new URL(value, base).toString();
        result = '';
      } else if (value.startsWith('#')) {
        result = value;
      } else if (name === 'srcset') {
        result = value
          .split(' ')
          .map((part) => {
            // `1x`, `200w,` and the like are not links
            if (/^[\d.]+[wx],?$/.test(part)) return part;
            const { url } = attributeLink(part);
            return names.get(url) || url;
          })
          .join(' ');
      } else {
        const { url, hash } = attributeLink(value);
        result = (names.get(url) || url) + hash;
      }
      return `${rawName}=${quote}${result}${quote}`;
    });

  // one pass, so that a <base> only applies to what follows it
  return html.replace(
    HTML_TOKEN,
    (token, tagName?: string, attributes?: string, styleContent?: string) => {
      if (!tagName || attributes === undefined) return token;
      const start = `<${tagName}${rewriteAttributes(
        tagName.toLowerCase(),
        attributes,
      )}>`;
      return start + rewriteCss(styleContent || '', css);
    },
  );
}

export function readMhtml(
  mhtml: string,
  rename: (filename: string) => string,
): MhtmlAsset[] {
  const boundary = /boundary="(.*)"/.exec(mhtml)?.[1];
  if (!boundary) throw new Error('not an MHTML document: no boundary');
  // the first piece is the document header, the last what follows the end mark
  const parts = mhtml.split(`--${boundary}`).slice(1, -1).map(parsePart);

  // the order of the `rename` calls decides the names
  const names = new Map<string, string>();
  for (const { location } of parts) {
    if (location) names.set(location.trim(), rename(location));
  }
  for (const { id, location } of parts) {
    if (id) names.set(`cid:${id}`, rename(location || id));
  }

  for (const part of parts) {
    const { type, location } = part;
    if (type === 'text/html' || type === 'image/svg+xml') {
      part.body = rewriteHtml(
        part.body,
        names,
        location,
        type === 'image/svg+xml',
      );
    } else if (type === 'text/css') {
      part.body = rewriteCss(part.body, (link) => {
        const url = new URL(link, location).toString();
        return names.get(url) || url;
      });
    }
  }

  return parts.map(({ location, id, body }) => ({
    filename: rename(location || (id as string)),
    content: body,
  }));
}
