import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Classifier, EcoreModel, ElementRef } from '../src/ecore/model.js';
import { EcoreError, readEcore, type ReadEcoreResult } from '../src/ecore/readEcore.js';
import { writeEcore } from '../src/ecore/writeEcore.js';
import { attributeOf, parseXml, type XmlElement } from '../src/ecore/xml.js';

const LIBRARY = fixture('library.ecore');
const STRING = 'ecore:EDataType http://www.eclipse.org/emf/2002/Ecore#//EString';

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/ecore/${name}`, import.meta.url), 'utf8');
}

/** Reads with IDs `id1`, `id2`, …, so that reading the same metamodel again gives the same IDs. */
function read(text: string): ReadEcoreResult {
  let next = 0;
  return readEcore(text, { newId: () => `id${++next}` });
}

function classifier(model: EcoreModel, name: string): Classifier {
  const found = model.classifiers.find((candidate) => candidate.name === name);
  if (!found) {
    throw new Error(`No classifier ${name}`);
  }
  return found;
}

function local(model: EcoreModel, name: string): ElementRef {
  return { kind: 'local', id: classifier(model, name).id, fallback: name };
}

/** An element with its attributes sorted by name, so that only their values are compared. */
function normalized(element: XmlElement): XmlElement {
  return {
    name: element.name,
    attributes: [...element.attributes].sort((a, b) => a.name.localeCompare(b.name)),
    children: element.children.map(normalized),
  };
}

function wrap(classifiers: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<ecore:EPackage xmi:version="2.0" xmlns:xmi="http://www.omg.org/XMI" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ecore="http://www.eclipse.org/emf/2002/Ecore" name="p" nsURI="http://example.org/p" nsPrefix="p">
${classifiers}
</ecore:EPackage>`;
}

describe('readEcore', () => {
  it('reads the package', () => {
    const model = read(LIBRARY);

    expect(model.package.name).toBe('library');
    expect(model.package.nsURI).toBe('http://example.org/library');
    expect(model.package.nsPrefix).toBe('lib');
    expect(model.package.extraAttributes.map(({ name }) => name)).toEqual([
      'xmi:version',
      'xmlns:xmi',
      'xmlns:xsi',
      'xmlns:ecore',
    ]);
    expect(model.unsupported).toEqual([]);
  });

  it('reads classes, enums and data types in order', () => {
    const model = read(LIBRARY);

    expect(model.classifiers.map(({ name, kind }) => [name, kind])).toEqual([
      ['Library', 'class'],
      ['Item', 'class'],
      ['Lendable', 'class'],
      ['Book', 'class'],
      ['Writer', 'class'],
      ['BookCategory', 'enum'],
      ['Date', 'dataType'],
    ]);
    expect(classifier(model, 'Item').abstract).toBe(true);
    expect(classifier(model, 'Lendable').interface).toBe(true);
    expect(classifier(model, 'Date').extraAttributes).toEqual([
      { name: 'instanceClassName', value: 'java.util.Date' },
    ]);
  });

  it('gives every element its own ID', () => {
    const model = readEcore(LIBRARY);
    const library = classifier(model, 'Library');
    const ids = [
      ...model.classifiers.map(({ id }) => id),
      ...model.classifiers.flatMap((c) => [...c.attributes, ...c.references, ...c.literals]),
      ...library.operations,
      ...library.operations.flatMap((operation) => operation.parameters),
    ].map((element) => (typeof element === 'string' ? element : element.id));

    expect(new Set(ids).size).toBe(ids.length);
  });

  it('points supertypes, types and targets of the same metamodel to IDs, and keeps others as written', () => {
    const model = read(LIBRARY);
    const book = classifier(model, 'Book');
    const library = classifier(model, 'Library');

    expect(book.supertypes).toEqual([
      local(model, 'Item'),
      local(model, 'Lendable'),
      { kind: 'external', href: 'ecore:EClass other.ecore#//Archivable' },
    ]);
    expect(book.attributes.map(({ name, type }) => [name, type])).toEqual([
      ['title', { kind: 'external', href: STRING }],
      ['category', local(model, 'BookCategory')],
      ['pages', { kind: 'external', href: 'ecore:EDataType http://www.eclipse.org/emf/2002/Ecore#//EInt' }],
    ]);
    expect(library.references.map(({ name, target }) => [name, target])).toEqual([
      ['books', local(model, 'Book')],
      ['writers', local(model, 'Writer')],
      ['branchOf', { kind: 'external', href: 'ecore:EClass other.ecore#//Organisation' }],
    ]);
  });

  it('points opposites to the IDs of the opposite references', () => {
    const model = read(LIBRARY);
    const books = classifier(model, 'Library').references[0];
    const library = classifier(model, 'Book').references[0];

    expect(books.opposite).toEqual({ kind: 'local', id: library.id, fallback: 'Book/library' });
    expect(library.opposite).toEqual({ kind: 'local', id: books.id, fallback: 'Library/books' });
    expect(books.containment).toBe(true);
  });

  it('reads bounds, with 0..1 when they are unset', () => {
    const model = read(LIBRARY);
    const [library, authors] = classifier(model, 'Book').references;

    expect([library.lower, library.upper]).toEqual([1, 1]);
    expect([authors.lower, authors.upper]).toEqual([1, -1]);
    expect(classifier(model, 'Writer').attributes[0]).toMatchObject({ lower: 0, upper: 1 });
  });

  it('reads operations with their parameters', () => {
    const model = read(LIBRARY);
    const [findBook] = classifier(model, 'Library').operations;

    expect(findBook.name).toBe('findBook');
    expect(findBook.returnType).toEqual(local(model, 'Book'));
    expect(findBook.parameters.map(({ name, type, upper }) => [name, type, upper])).toEqual([
      ['title', { kind: 'external', href: STRING }, 1],
      ['categories', local(model, 'BookCategory'), -1],
    ]);
  });

  it('reads enum literals with their values', () => {
    const model = read(LIBRARY);

    expect(classifier(model, 'BookCategory').literals.map(({ name, value }) => [name, value])).toEqual([
      ['Mystery', 0],
      ['ScienceFiction', 1],
      ['Biography', 2],
    ]);
  });

  it('takes descriptions out of the GenModel annotation and keeps its other details', () => {
    const model = read(LIBRARY);
    const library = classifier(model, 'Library');
    const [findBook] = library.operations;

    expect(library.description).toBe('A library & its <books>,\non two lines with "quotes".');
    expect(library.extraChildren).toEqual([]);
    expect(findBook.description).toBe('Finds a book by its title.');
    expect(findBook.extraChildren).toHaveLength(1);
    expect(findBook.extraChildren[0].children.map((detail) => attributeOf(detail, 'key'))).toEqual(['body']);
    expect(classifier(model, 'Item').description).toBe('');
  });

  it('keeps what it does not model', () => {
    const model = read(LIBRARY);
    const book = classifier(model, 'Book');

    expect(book.extraChildren.map((child) => attributeOf(child, 'source'))).toEqual(['uml.visibility']);
    expect(book.attributes[2].extraAttributes.map(({ name }) => name)).toEqual([
      'volatile',
      'transient',
      'derived',
    ]);
    expect(model.package.extraChildren).toHaveLength(1);
  });

  it('gives the same IDs when the same metamodel is read again', () => {
    expect(read(LIBRARY)).toEqual(read(LIBRARY));
  });

  it('keeps a reference to an unknown classifier as written', () => {
    const model = read(
      wrap('<eClassifiers xsi:type="ecore:EClass" name="A" eSuperTypes="#//Missing #//@eClassifiers.0"/>'),
    );

    expect(model.classifiers[0].supertypes).toEqual([
      { kind: 'external', href: '#//Missing' },
      { kind: 'external', href: '#//@eClassifiers.0' },
    ]);
  });

  it('reports sub-packages and generic types as unsupported', () => {
    const model = read(fixture('generic.ecore'));

    expect(model.unsupported).toEqual(['generic types', 'sub-packages']);
    expect(model.classifiers.map(({ name }) => name)).toEqual(['Container']);
  });

  it.each([
    ['an unknown classifier type', '<eClassifiers xsi:type="ecore:EFoo" name="A"/>', 'classifiers of type ecore:EFoo'],
    [
      'an unknown feature type',
      '<eClassifiers xsi:type="ecore:EClass" name="A"><eStructuralFeatures xsi:type="ecore:EFoo" name="x"/></eClassifiers>',
      'structural features of type ecore:EFoo',
    ],
    [
      'a bound that is not a whole number',
      '<eClassifiers xsi:type="ecore:EClass" name="A"><eStructuralFeatures xsi:type="ecore:EAttribute" name="x" upperBound="many"/></eClassifiers>',
      'the number "many"',
    ],
  ])('reports %s as unsupported', (_, classifiers, reason) => {
    expect(read(wrap(classifiers)).unsupported).toEqual([reason]);
  });

  it('reports other namespace prefixes as unsupported', () => {
    const text = wrap('').replace('xmlns:ecore="http://www.eclipse.org/emf/2002/Ecore"', 'xmlns:ecore="urn:other"');

    expect(read(text).unsupported).toEqual(['the prefix ecore not bound to http://www.eclipse.org/emf/2002/Ecore']);
  });

  it.each([
    ['text that is not XML', 'not xml'],
    ['an XMI file with several packages', '<xmi:XMI xmlns:xmi="http://www.omg.org/XMI"/>'],
  ])('rejects %s', (_, text) => {
    expect(() => readEcore(text)).toThrow(EcoreError);
  });
});

describe('writeEcore', () => {
  it('writes the metamodel it read back unchanged', () => {
    const written = writeEcore(read(LIBRARY));

    expect(normalized(parseXml(written))).toEqual(normalized(parseXml(LIBRARY)));
  });

  it('gives the same entries when its ecore is read again', () => {
    const model = read(LIBRARY);

    expect(read(writeEcore(model))).toEqual(model);
  });

  it('writes the same text when written again', () => {
    const once = writeEcore(read(LIBRARY));

    expect(writeEcore(read(once))).toBe(once);
  });

  it('writes the new name of a renamed classifier everywhere it is used', () => {
    const model = read(LIBRARY);
    classifier(model, 'Book').name = 'Publication';

    const written = read(writeEcore(model));

    expect(written.classifiers.map(({ name }) => name)).toContain('Publication');
    expect(classifier(written, 'Library').references[0].target).toEqual(local(written, 'Publication'));
    expect(classifier(written, 'Library').operations[0].returnType).toEqual(local(written, 'Publication'));
    expect(classifier(written, 'Writer').references[0].opposite).toMatchObject({
      kind: 'local',
      fallback: 'Publication/authors',
    });
  });

  it('writes several supertypes', () => {
    const model = read(LIBRARY);
    const writer = classifier(model, 'Writer');
    writer.supertypes = [local(model, 'Item'), local(model, 'Lendable')];

    const written = parseXml(writeEcore(model));
    const writerElement = written.children.find((child) => attributeOf(child, 'name') === 'Writer');

    expect(attributeOf(writerElement!, 'eSuperTypes')).toBe('#//Item #//Lendable');
  });

  it('leaves out deleted classifiers and members, but keeps references to a deleted classifier by its name', () => {
    const model = read(LIBRARY);
    classifier(model, 'Writer').softDeleted = true;
    classifier(model, 'Book').attributes[0].softDeleted = true;
    classifier(model, 'Library').operations[0].softDeleted = true;
    classifier(model, 'BookCategory').literals[0].softDeleted = true;

    const written = read(writeEcore(model));

    expect(written.classifiers.map(({ name }) => name)).not.toContain('Writer');
    expect(classifier(written, 'Book').attributes.map(({ name }) => name)).toEqual(['category', 'pages']);
    expect(classifier(written, 'Library').operations).toEqual([]);
    expect(classifier(written, 'BookCategory').literals.map(({ name }) => name)).toEqual([
      'ScienceFiction',
      'Biography',
    ]);
    expect(classifier(written, 'Library').references[1].target).toEqual({ kind: 'external', href: '#//Writer' });
  });

  it('writes the fallback path of an element that no longer exists', () => {
    const model = read(LIBRARY);
    const library = classifier(model, 'Library');
    model.classifiers = model.classifiers.filter(({ name }) => name !== 'Book');

    const written = read(writeEcore(model));

    expect(classifier(written, 'Library').references[0]).toMatchObject({
      target: { kind: 'external', href: '#//Book' },
      opposite: { kind: 'external', href: '#//Book/library' },
    });
    expect(library.references[0].target).toMatchObject({ kind: 'local' });
  });

  it('writes a changed description, and removes the annotation when it is cleared', () => {
    const model = read(LIBRARY);
    const library = classifier(model, 'Library');
    const [findBook] = library.operations;
    library.description = 'New text';
    findBook.description = '';
    classifier(model, 'Item').description = 'Something to lend';

    const written = read(writeEcore(model));

    expect(classifier(written, 'Library').description).toBe('New text');
    expect(classifier(written, 'Item').description).toBe('Something to lend');
    expect(classifier(written, 'Library').operations[0].description).toBe('');
    expect(classifier(written, 'Library').operations[0].extraChildren[0].children).toHaveLength(1);
  });

  it('writes attributes before references when a class mixes them', () => {
    const text = wrap(`<eClassifiers xsi:type="ecore:EClass" name="A">
    <eStructuralFeatures xsi:type="ecore:EReference" name="r" eType="#//A"/>
    <eStructuralFeatures xsi:type="ecore:EAttribute" name="a" eType="${STRING}"/>
  </eClassifiers>`);

    const written = parseXml(writeEcore(read(text)));

    expect(written.children[0].children.map((child) => attributeOf(child, 'name'))).toEqual(['a', 'r']);
  });

  it('writes a package built from scratch with the namespace declarations it needs', () => {
    const written = writeEcore({
      package: { name: 'fresh', nsURI: 'http://example.org/fresh', nsPrefix: 'fresh', extraAttributes: [], extraChildren: [] },
      classifiers: [
        {
          id: 'a',
          kind: 'class',
          name: 'A',
          description: '',
          abstract: false,
          interface: false,
          supertypes: [],
          attributes: [
            {
              id: 'x',
              name: 'x',
              type: { kind: 'external', href: STRING },
              lower: 0,
              upper: -1,
              description: '',
              softDeleted: false,
              extraAttributes: [],
              extraChildren: [],
            },
          ],
          references: [],
          operations: [],
          literals: [],
          softDeleted: false,
          extraAttributes: [],
          extraChildren: [],
        },
      ],
    });

    const model = read(written);
    expect(model.unsupported).toEqual([]);
    expect(model.package.name).toBe('fresh');
    expect(model.classifiers[0].attributes[0]).toMatchObject({ name: 'x', upper: -1 });
  });
});
