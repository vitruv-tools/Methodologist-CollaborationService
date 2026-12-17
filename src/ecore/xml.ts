/**
 * A small XML reader and writer for ecore files. Ecore files keep everything in elements and
 * attributes, so only those are kept: text, comments and processing instructions are skipped, and
 * a document type is rejected. Node has no XML parser, and this avoids a dependency for it.
 */

export interface XmlAttribute {
  name: string;
  value: string;
}

export interface XmlElement {
  name: string;
  attributes: XmlAttribute[];
  children: XmlElement[];
}

/** The text isn't well-formed XML, or uses something this reader doesn't support. */
export class XmlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'XmlError';
  }
}

const PREDEFINED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

/** Characters that end a name: whitespace, `/`, `>`, `=`, quotes and `<`. */
const NAME_END = /[\s/>="'<]/;

/**
 * Reads an XML document and returns its root element.
 *
 * @throws XmlError if the text isn't well-formed XML or has a document type
 */
export function parseXml(text: string): XmlElement {
  const reader = new Reader(text.startsWith('﻿') ? text.slice(1) : text);
  reader.skipMisc();
  if (reader.startsWith('<!DOCTYPE')) {
    throw reader.error('Document types are not supported');
  }
  if (!reader.startsWith('<')) {
    throw reader.error('Expected the root element');
  }
  const root = reader.readElement();
  reader.skipMisc();
  if (!reader.atEnd()) {
    throw reader.error('Unexpected content after the root element');
  }
  return root;
}

/** Writes a root element as an XML document with an XML declaration, indented by two spaces. */
export function serializeXml(root: XmlElement): string {
  const lines = ['<?xml version="1.0" encoding="UTF-8"?>'];
  writeElement(root, '', lines);
  return lines.join('\n') + '\n';
}

/** The value of an element's attribute, or `undefined` if it has none. */
export function attributeOf(element: XmlElement, name: string): string | undefined {
  return element.attributes.find((attribute) => attribute.name === name)?.value;
}

function writeElement(element: XmlElement, indent: string, lines: string[]): void {
  const attributes = element.attributes
    .map((attribute) => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`)
    .join('');
  if (element.children.length === 0) {
    lines.push(`${indent}<${element.name}${attributes}/>`);
    return;
  }
  lines.push(`${indent}<${element.name}${attributes}>`);
  for (const child of element.children) {
    writeElement(child, indent + '  ', lines);
  }
  lines.push(`${indent}</${element.name}>`);
}

/** Escapes an attribute value; line breaks and tabs as character references, so they survive. */
function escapeAttribute(value: string): string {
  return value.replace(/[&<>"\n\r\t]/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      case '\n':
        return '&#xA;';
      case '\r':
        return '&#xD;';
      default:
        return '&#x9;';
    }
  });
}

class Reader {
  private position = 0;

  constructor(private readonly text: string) {}

  atEnd(): boolean {
    return this.position >= this.text.length;
  }

  startsWith(prefix: string): boolean {
    return this.text.startsWith(prefix, this.position);
  }

  error(message: string): XmlError {
    const before = this.text.slice(0, this.position);
    const line = before.split('\n').length;
    const column = this.position - before.lastIndexOf('\n');
    return new XmlError(`${message} at line ${line}, column ${column}`);
  }

  /** Skips whitespace, comments, processing instructions and the XML declaration. */
  skipMisc(): void {
    for (;;) {
      this.skipWhitespace();
      if (this.startsWith('<!--')) {
        this.skipPast('-->', 'Unclosed comment');
      } else if (this.startsWith('<?')) {
        this.skipPast('?>', 'Unclosed processing instruction');
      } else {
        return;
      }
    }
  }

  /** Reads an element; the reader is at its `<`. */
  readElement(): XmlElement {
    this.position++;
    const name = this.readName();
    const attributes = this.readAttributes();
    if (this.startsWith('/>')) {
      this.position += 2;
      return { name, attributes, children: [] };
    }
    this.expect('>');
    const children = this.readContent(name);
    return { name, attributes, children };
  }

  private readAttributes(): XmlAttribute[] {
    const attributes: XmlAttribute[] = [];
    for (;;) {
      const hadWhitespace = this.skipWhitespace();
      if (this.atEnd()) {
        throw this.error('Unclosed start tag');
      }
      if (this.startsWith('>') || this.startsWith('/>')) {
        return attributes;
      }
      if (!hadWhitespace) {
        throw this.error('Expected whitespace before an attribute');
      }
      const name = this.readName();
      if (attributes.some((attribute) => attribute.name === name)) {
        throw this.error(`Duplicate attribute ${name}`);
      }
      this.skipWhitespace();
      this.expect('=');
      this.skipWhitespace();
      attributes.push({ name, value: this.readAttributeValue() });
    }
  }

  private readAttributeValue(): string {
    const quote = this.text[this.position];
    if (quote !== '"' && quote !== "'") {
      throw this.error('Expected a quoted attribute value');
    }
    const end = this.text.indexOf(quote, this.position + 1);
    if (end < 0) {
      throw this.error('Unclosed attribute value');
    }
    const raw = this.text.slice(this.position + 1, end);
    if (raw.includes('<')) {
      throw this.error('Attribute values must not contain <');
    }
    this.position = end + 1;
    // Literal line breaks and tabs in attribute values become spaces, as in every XML parser; ones
    // written as character references are kept.
    return this.decode(raw.replace(/\r\n|[\r\n\t]/g, ' '));
  }

  /** Reads the children of an element up to and including its end tag. */
  private readContent(name: string): XmlElement[] {
    const children: XmlElement[] = [];
    for (;;) {
      const next = this.text.indexOf('<', this.position);
      if (next < 0) {
        throw this.error(`Unclosed element ${name}`);
      }
      // Text between elements is skipped; ecore files keep nothing in it.
      this.decode(this.text.slice(this.position, next));
      this.position = next;
      if (this.startsWith('</')) {
        this.position += 2;
        const endName = this.readName();
        if (endName !== name) {
          throw this.error(`Expected </${name}> but found </${endName}>`);
        }
        this.skipWhitespace();
        this.expect('>');
        return children;
      }
      if (this.startsWith('<!--')) {
        this.skipPast('-->', 'Unclosed comment');
      } else if (this.startsWith('<![CDATA[')) {
        this.skipPast(']]>', 'Unclosed CDATA section');
      } else if (this.startsWith('<?')) {
        this.skipPast('?>', 'Unclosed processing instruction');
      } else if (this.startsWith('<!')) {
        throw this.error('Unsupported markup');
      } else {
        children.push(this.readElement());
      }
    }
  }

  private readName(): string {
    const start = this.position;
    while (!this.atEnd() && !NAME_END.test(this.text[this.position])) {
      this.position++;
    }
    if (this.position === start) {
      throw this.error('Expected a name');
    }
    return this.text.slice(start, this.position);
  }

  /** Replaces entity and character references. */
  private decode(raw: string): string {
    return raw.replace(/&([^;&\s]*);?/g, (match, reference: string) => {
      if (!match.endsWith(';')) {
        throw this.error('Unterminated reference');
      }
      if (reference.startsWith('#')) {
        const code = reference.startsWith('#x')
          ? Number.parseInt(reference.slice(2), 16)
          : Number.parseInt(reference.slice(1), 10);
        if (!Number.isInteger(code) || code < 0 || code > 0x10ffff) {
          throw this.error(`Invalid character reference &${reference};`);
        }
        return String.fromCodePoint(code);
      }
      const entity = PREDEFINED_ENTITIES[reference];
      if (entity === undefined) {
        throw this.error(`Unknown entity &${reference};`);
      }
      return entity;
    });
  }

  /** Skips whitespace and tells whether there was any. */
  private skipWhitespace(): boolean {
    const start = this.position;
    while (!this.atEnd() && /\s/.test(this.text[this.position])) {
      this.position++;
    }
    return this.position > start;
  }

  private skipPast(end: string, message: string): void {
    const index = this.text.indexOf(end, this.position);
    if (index < 0) {
      throw this.error(message);
    }
    this.position = index + end.length;
  }

  private expect(char: string): void {
    if (this.text[this.position] !== char) {
      throw this.error(`Expected ${char}`);
    }
    this.position++;
  }
}
