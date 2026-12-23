import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Array as YArray, Doc, Map as YMap } from 'yjs';
import { readEcore } from '../src/ecore/readEcore.js';
import { writeEcore } from '../src/ecore/writeEcore.js';
import {
  contentKeys,
  hasContents,
  liveModelKeys,
  positionsByName,
  projectModelKeys,
  readContents,
  removeContents,
  setContents,
  storedPositions,
  umlLayoutToStore,
} from '../src/metaModelContents.js';
import { Y } from '../src/yjs.js';

const LIBRARY = fixture('library.ecore');
const GENERIC = fixture('generic.ecore');
const NO_POSITIONS = new Map<string, { x: number; y: number }>();

function fixture(name: string): string {
  return readFileSync(new URL(`./fixtures/ecore/${name}`, import.meta.url), 'utf8');
}

/** IDs `id1`, `id2`, …, so that reading the same metamodel again gives the same IDs. */
function ids(): { newId: () => string } {
  let next = 0;
  return { newId: () => `id${++next}` };
}

function packageOf(doc: Doc, key = '1'): YMap<unknown> {
  return doc.getMap('package').get(key) as YMap<unknown>;
}

function classifiersOf(doc: Doc, key = '1'): YMap<YMap<unknown>> {
  return doc.getMap('classifiers').get(key) as YMap<YMap<unknown>>;
}

function classifierNamed(doc: Doc, name: string, key = '1'): [string, YMap<unknown>] {
  const found = [...classifiersOf(doc, key).entries()].find(([, classifier]) => classifier.get('name') === name);
  if (!found) {
    throw new Error(`No classifier ${name}`);
  }
  return found;
}

function layoutOf(doc: Doc, key = '1'): Record<string, unknown> {
  return (doc.getMap('umlLayout').get(key) as YMap<unknown>).toJSON();
}

function model(fields: Record<string, unknown>): YMap<unknown> {
  return new Y.Map<unknown>(
    Object.entries({ name: 'M', softDeleted: false, softDeletedVia: null, projectMetaModelId: 100, ...fields }),
  );
}

describe('setContents', () => {
  it('fills the package, the classifiers and their members as separate entries', () => {
    const doc = new Y.Doc();

    setContents(doc, '1', LIBRARY, NO_POSITIONS);

    expect(packageOf(doc).toJSON()).toMatchObject({
      name: 'library',
      nsURI: 'http://example.org/library',
      nsPrefix: 'lib',
      editable: true,
      problems: [],
    });
    expect([...classifiersOf(doc).values()].map((classifier) => classifier.get('name'))).toEqual([
      'Library',
      'Item',
      'Lendable',
      'Book',
      'Writer',
      'BookCategory',
      'Date',
    ]);
    const [, library] = classifierNamed(doc, 'Library');
    expect(library.get('description')).toBeInstanceOf(Y.Text);
    expect(String(library.get('description'))).toContain('A library & its <books>');
    const attributes = library.get('attributes') as YArray<YMap<unknown>>;
    expect(attributes).toBeInstanceOf(Y.Array);
    expect(attributes.toArray().map((attribute) => attribute.get('name'))).toEqual(['name', 'opened']);
    expect(attributes.get(0)).toBeInstanceOf(Y.Map);
    expect(attributes.get(0).get('description')).toBeInstanceOf(Y.Text);
    expect(attributes.get(0).get('softDeletedVia')).toBeNull();
    const [, book] = classifierNamed(doc, 'Book');
    const [itemId] = classifierNamed(doc, 'Item');
    expect(book.get('supertypes')).toContainEqual({ kind: 'local', id: itemId, fallback: 'Item' });
    const [, category] = classifierNamed(doc, 'BookCategory');
    expect(category.get('kind')).toBe('enum');
    expect(category.get('literals') as YArray<YMap<unknown>>).toHaveLength(3);
  });

  it('gives back the same ecore when read back', () => {
    const doc = new Y.Doc();

    setContents(doc, '1', LIBRARY, NO_POSITIONS, ids());

    expect(readContents(doc, '1')).toEqual(stripUnsupported(readEcore(LIBRARY, ids())));
    expect(writeEcore(readContents(doc, '1')!)).toBe(writeEcore(readEcore(LIBRARY, ids())));
  });

  it('keeps what a client changed when read back, e.g. a new attribute and a deleted class', () => {
    const doc = new Y.Doc();
    setContents(doc, '1', LIBRARY, NO_POSITIONS, ids());
    const [, writer] = classifierNamed(doc, 'Writer');
    const [, date] = classifierNamed(doc, 'Date');

    doc.transact(() => {
      (writer.get('attributes') as YArray<YMap<unknown>>).push([
        new Y.Map<unknown>(
          Object.entries({
            id: 'new',
            name: 'born',
            type: { kind: 'external', href: 'ecore:EDataType http://www.eclipse.org/emf/2002/Ecore#//EInt' },
            lower: 0,
            upper: 1,
            description: new Y.Text('Year of birth'),
            softDeleted: false,
            softDeletedVia: null,
            extraAttributes: [],
            extraChildren: [],
          }),
        ),
      ]);
      date.set('softDeleted', true);
    });

    const written = writeEcore(readContents(doc, '1')!);
    expect(written).toContain('name="born"');
    expect(written).toContain('Year of birth');
    expect(written).not.toContain('name="Date"');
  });

  it('marks a metamodel the entries cannot represent as not editable, with the reasons', () => {
    const doc = new Y.Doc();

    setContents(doc, '1', GENERIC, NO_POSITIONS);

    expect(packageOf(doc).get('editable')).toBe(false);
    expect(packageOf(doc).get('problems')).toContain('generic types');
    expect(classifiersOf(doc).size).toBeGreaterThan(0);
  });

  it('marks a metamodel whose ecore cannot be read as not editable, without classifiers', () => {
    const doc = new Y.Doc();

    setContents(doc, '1', '<notAnEcore/>', NO_POSITIONS);

    expect(packageOf(doc).get('editable')).toBe(false);
    expect(packageOf(doc).get('problems')).toEqual([
      'The root of an ecore file must be ecore:EPackage, not notAnEcore',
    ]);
    expect(classifiersOf(doc).size).toBe(0);
    expect(layoutOf(doc)).toEqual({});
  });

  it('gives classes the positions of their names', () => {
    const doc = new Y.Doc();

    setContents(doc, '1', LIBRARY, new Map([['Book', { x: 10, y: 20 }], ['Gone', { x: 1, y: 2 }]]));

    const [bookId] = classifierNamed(doc, 'Book');
    expect(layoutOf(doc)).toEqual({ [bookId]: { x: 10, y: 20 } });
    expect(positionsByName(doc, '1')).toEqual(new Map([['Book', { x: 10, y: 20 }]]));
  });

  it('replaces the contents a metamodel had, in one change', () => {
    const doc = new Y.Doc();
    setContents(doc, '1', LIBRARY, NO_POSITIONS);
    let changes = 0;
    doc.on('update', () => (changes += 1));

    setContents(doc, '1', GENERIC, NO_POSITIONS);

    expect(changes).toBe(1);
    expect(packageOf(doc).get('name')).not.toBe('library');
    expect([...classifiersOf(doc).values()].map((classifier) => classifier.get('name'))).not.toContain('Library');
  });

  it("joins the caller's transaction and origin", () => {
    const doc = new Y.Doc();
    const origins: unknown[] = [];
    doc.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));

    doc.transact(() => {
      doc.getMap('models').set('1', model({}));
      setContents(doc, '1', LIBRARY, NO_POSITIONS);
    }, 'server');

    expect(origins).toEqual(['server']);
  });
});

describe('positionsByName', () => {
  it('finds none for a metamodel without contents, and skips positions of classes it lacks', () => {
    const doc = new Y.Doc();
    expect(positionsByName(doc, '1')).toEqual(new Map());

    setContents(doc, '1', LIBRARY, new Map([['Book', { x: 1, y: 2 }]]));
    (doc.getMap('umlLayout').get('1') as YMap<unknown>).set('gone', { x: 3, y: 4 });

    expect(positionsByName(doc, '1')).toEqual(new Map([['Book', { x: 1, y: 2 }]]));
  });

  it('skips deleted classes, so they do not hide a live class of the same name', () => {
    const doc = new Y.Doc();
    setContents(doc, '1', LIBRARY, new Map([['Book', { x: 1, y: 2 }]]));
    const [, book] = classifierNamed(doc, 'Book');
    book.set('softDeleted', true);
    classifiersOf(doc).set('new-book', new Y.Map<unknown>([['name', 'Book']]));
    (doc.getMap('umlLayout').get('1') as YMap<unknown>).set('new-book', { x: 7, y: 8 });

    expect(positionsByName(doc, '1')).toEqual(new Map([['Book', { x: 7, y: 8 }]]));
  });
});

describe('umlLayoutToStore', () => {
  it('stores the class positions by name, keeping those of metamodels without contents', () => {
    const doc = new Y.Doc();
    doc.getMap('models').set('1', model({}));
    doc.getMap('models').set('2', model({ softDeleted: true }));
    setContents(doc, '1', LIBRARY, new Map([['Book', { x: 1, y: 2 }]]));
    const stored = { '1': { Old: { x: 0, y: 0 } }, '2': { Seat: { x: 3, y: 4 } }, '9': { Gone: { x: 5, y: 6 } } };

    expect(umlLayoutToStore(doc, stored)).toEqual({ '1': { Book: { x: 1, y: 2 } }, '2': { Seat: { x: 3, y: 4 } } });
  });

  it('leaves out metamodels without positions', () => {
    const doc = new Y.Doc();
    doc.getMap('models').set('1', model({}));
    setContents(doc, '1', LIBRARY, NO_POSITIONS);

    expect(umlLayoutToStore(doc, { '1': { Book: { x: 1, y: 2 } } })).toEqual({});
  });

  it('ignores stored entries that are not objects', () => {
    const doc = new Y.Doc();
    doc.getMap('models').set('1', model({}));

    expect(umlLayoutToStore(doc, { '1': 5 })).toEqual({});
    expect(umlLayoutToStore(doc, undefined)).toEqual({});
  });
});

describe('removeContents and contentKeys', () => {
  it('removes all three entries of a metamodel and leaves the others', () => {
    const doc = new Y.Doc();
    setContents(doc, '1', LIBRARY, NO_POSITIONS);
    setContents(doc, '2', LIBRARY, NO_POSITIONS);
    expect(contentKeys(doc)).toEqual(new Set(['1', '2']));

    removeContents(doc, '1');

    expect(hasContents(doc, '1')).toBe(false);
    expect(doc.getMap('classifiers').has('1')).toBe(false);
    expect(doc.getMap('umlLayout').has('1')).toBe(false);
    expect(contentKeys(doc)).toEqual(new Set(['2']));
  });

  it('finds keys that have only some of the entries', () => {
    const doc = new Y.Doc();
    doc.getMap('umlLayout').set('3', new Y.Map());

    expect(contentKeys(doc)).toEqual(new Set(['3']));
    expect(hasContents(doc, '3')).toBe(false);
  });
});

describe('readContents', () => {
  it('returns undefined for a metamodel without contents', () => {
    expect(readContents(new Y.Doc(), '1')).toBeUndefined();
  });

  it('reads values of the wrong type as empty', () => {
    const doc = new Y.Doc();
    doc.transact(() => {
      doc.getMap('package').set('1', new Y.Map<unknown>(Object.entries({ name: 5, extraAttributes: 'x' })));
      const classifiers = new Y.Map<unknown>();
      classifiers.set(
        'c',
        new Y.Map<unknown>(
          Object.entries({
            kind: 'other',
            name: null,
            supertypes: [{ kind: 'local' }, { kind: 'external', href: 'x#//Y' }],
            attributes: new Y.Array(),
            operations: 'none',
          }),
        ),
      );
      doc.getMap('classifiers').set('1', classifiers);
    });

    expect(readContents(doc, '1')).toEqual({
      package: { name: '', nsURI: '', nsPrefix: '', extraAttributes: [], extraChildren: [] },
      classifiers: [
        {
          id: 'c',
          kind: 'class',
          name: '',
          description: '',
          abstract: false,
          interface: false,
          supertypes: [{ kind: 'external', href: 'x#//Y' }],
          attributes: [],
          references: [],
          operations: [],
          literals: [],
          softDeleted: false,
          extraAttributes: [],
          extraChildren: [],
        },
      ],
    });
  });
});

describe('liveModelKeys and projectModelKeys', () => {
  it('lists the metamodels that are not deleted and have their project copy', () => {
    const doc = new Y.Doc();
    const models = doc.getMap('models');
    models.set('1', model({}));
    models.set('2', model({ softDeleted: true }));
    models.set('3', model({ softDeleted: true, permanentlyDeleted: true }));
    models.set('4', model({ projectMetaModelId: null })); // added, not written back yet
    models.set('5', 'not a metamodel');

    expect(liveModelKeys(doc)).toEqual(['1']);
  });

  it("lists a project's metamodels that aren't removed, by library ID", () => {
    expect(
      projectModelKeys({
        id: 1,
        name: 'P',
        metaModels: [{ id: 101, sourceId: 1 }, { id: 102, sourceId: null }, { id: 103, sourceId: 3 }],
        removedMetaModels: [{ id: 104, sourceId: 4 }],
      }),
    ).toEqual(['1', '3']);
  });
});

describe('storedPositions', () => {
  it("reads a metamodel's class positions from the stored layout, leaving out what isn't one", () => {
    const layout = {
      metaModels: {},
      umlLayout: { '1': { Book: { x: 1, y: 2 }, Bad: { x: 'a', y: 0 }, Worse: null }, '2': { Writer: { x: 3, y: 4 } } },
    };

    expect(storedPositions(layout, '1')).toEqual(new Map([['Book', { x: 1, y: 2 }]]));
    expect(storedPositions(layout, '3')).toEqual(new Map());
    expect(storedPositions(null, '1')).toEqual(new Map());
    expect(storedPositions({ umlLayout: [] }, '1')).toEqual(new Map());
  });
});

function stripUnsupported<T extends { unsupported: string[] }>(read: T): Omit<T, 'unsupported'> {
  const { unsupported: _unsupported, ...model } = read;
  return model;
}
