import { describe, expect, it } from 'vitest';
import { attributeOf, parseXml, serializeXml, XmlError, type XmlElement } from '../src/ecore/xml.js';

describe('parseXml', () => {
  it('reads elements with their attributes and children', () => {
    const root = parseXml('<a x="1" y=\'2\'><b/><c z="3"><d/></c></a>');

    expect(root).toEqual({
      name: 'a',
      attributes: [
        { name: 'x', value: '1' },
        { name: 'y', value: '2' },
      ],
      children: [
        { name: 'b', attributes: [], children: [] },
        {
          name: 'c',
          attributes: [{ name: 'z', value: '3' }],
          children: [{ name: 'd', attributes: [], children: [] }],
        },
      ],
    });
  });

  it('skips the declaration, a byte order mark, comments, processing instructions, CDATA and text', () => {
    const root = parseXml(
      '﻿<?xml version="1.0"?>\n<!-- before --><a>text <!-- inside --><?pi x?><![CDATA[<b/>]]>\n  <b/></a>\n<!-- after -->\n',
    );

    expect(root.children.map((child) => child.name)).toEqual(['b']);
  });

  it('decodes entity and character references in attribute values', () => {
    const root = parseXml('<a v="&lt;&gt;&amp;&quot;&apos;&#65;&#x42;&#xA;"/>');

    expect(attributeOf(root, 'v')).toBe('<>&"\'AB\n');
  });

  it('turns literal line breaks and tabs in attribute values into spaces', () => {
    const root = parseXml('<a v="one\r\ntwo\nthree\tfour"/>');

    expect(attributeOf(root, 'v')).toBe('one two three four');
  });

  it('accepts whitespace around = and before the end of a tag', () => {
    const root = parseXml('<a x = "1" ></a >');

    expect(attributeOf(root, 'x')).toBe('1');
  });

  it.each([
    ['an empty text', ''],
    ['text before the root', 'x<a/>'],
    ['a document type', '<!DOCTYPE a><a/>'],
    ['an unclosed element', '<a><b/>'],
    ['a mismatched end tag', '<a></b>'],
    ['a duplicate attribute', '<a x="1" x="2"/>'],
    ['an unquoted attribute value', '<a x=1/>'],
    ['an unclosed attribute value', '<a x="1/>'],
    ['< in an attribute value', '<a x="<"/>'],
    ['an unknown entity', '<a x="&nbsp;"/>'],
    ['an unterminated reference', '<a x="a & b"/>'],
    ['an invalid character reference', '<a x="&#xZZ;"/>'],
    ['attributes without whitespace between them', '<a x="1"y="2"/>'],
    ['content after the root', '<a/><b/>'],
    ['an unclosed comment', '<a><!-- </a>'],
    ['a missing name', '< a/>'],
  ])('rejects %s', (_, text) => {
    expect(() => parseXml(text)).toThrow(XmlError);
  });

  it('reports the line and column of a problem', () => {
    expect(() => parseXml('<a>\n  <b></c>\n</a>')).toThrow(/line 2, column/);
  });
});

describe('serializeXml', () => {
  it('writes a declaration and indented elements, with empty ones closed at once', () => {
    const root: XmlElement = {
      name: 'a',
      attributes: [{ name: 'x', value: '1' }],
      children: [{ name: 'b', attributes: [], children: [{ name: 'c', attributes: [], children: [] }] }],
    };

    expect(serializeXml(root)).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n<a x="1">\n  <b>\n    <c/>\n  </b>\n</a>\n',
    );
  });

  it('escapes attribute values so that they are read back unchanged', () => {
    const value = 'a & b < c > d "e" \'f\'\nline\r\ttab';
    const root: XmlElement = { name: 'a', attributes: [{ name: 'v', value }], children: [] };

    const written = serializeXml(root);

    expect(written).toContain('v="a &amp; b &lt; c &gt; d &quot;e&quot; \'f\'&#xA;line&#xD;&#x9;tab"');
    expect(attributeOf(parseXml(written), 'v')).toBe(value);
  });
});
