/**
 * The contents of the project's metamodels in the shared document (`package`, `classifiers` and
 * `umlLayout`), turned from ecore files with `readEcore` and back into the form `writeEcore` takes.
 */

import type { Array as YArray, Doc, Map as YMap } from 'yjs';
import type { ProjectDetails } from './backend.js';
import {
  CLASSIFIERS,
  MODELS,
  PACKAGE,
  STORED_UML_LAYOUT,
  UML_LAYOUT,
  type AttributeFields,
  type ClassifierFields,
  type LiteralFields,
  type ModelFields,
  type OperationFields,
  type PackageFields,
  type Position,
  type ReferenceFields,
} from './document.js';
import type {
  Attribute,
  Classifier,
  EcoreModel,
  ElementRef,
  Extras,
  Literal,
  Operation,
  Parameter,
  Reference,
} from './ecore/model.js';
import { EcoreError, readEcore, type ReadEcoreOptions } from './ecore/readEcore.js';
import type { XmlElement } from './ecore/xml.js';
import { Y } from './yjs.js';

/** Class positions by classifier name, as the project's layout stores them. */
export type PositionsByName = ReadonlyMap<string, Position>;

/**
 * Fills the contents of a metamodel from its ecore, replacing those it has, as one change with the
 * caller's transaction (or a new one with no origin). Every element gets a new ID. Classes get the
 * positions of `positions` by their name.
 *
 * A metamodel the entries can't represent without losing something gets `editable: false`, and the
 * reasons in `problems`. One whose ecore can't be read at all gets no classifiers, and the reason.
 */
export function setContents(
  doc: Doc,
  key: string,
  ecore: string,
  positions: PositionsByName,
  options?: ReadEcoreOptions,
): void {
  let model: EcoreModel;
  let problems: string[];
  try {
    const read = readEcore(ecore, options);
    model = read;
    problems = read.unsupported;
  } catch (error) {
    if (!(error instanceof EcoreError)) {
      throw error;
    }
    model = {
      package: { name: '', nsURI: '', nsPrefix: '', extraAttributes: [], extraChildren: [] },
      classifiers: [],
    };
    problems = [error.message];
  }
  doc.transact(() => {
    const { name, nsURI, nsPrefix, extraAttributes, extraChildren } = model.package;
    doc.getMap(PACKAGE).set(
      key,
      yMap<PackageFields>({
        name,
        nsURI,
        nsPrefix,
        editable: problems.length === 0,
        problems,
        ...extras({ extraAttributes, extraChildren }),
      }),
    );
    const classifiers = new Y.Map<unknown>();
    const layout = new Y.Map<unknown>();
    for (const classifier of model.classifiers) {
      classifiers.set(classifier.id, classifierMap(classifier));
      const position = positions.get(classifier.name);
      if (position !== undefined) {
        layout.set(classifier.id, { x: position.x, y: position.y });
      }
    }
    doc.getMap(CLASSIFIERS).set(key, classifiers);
    doc.getMap(UML_LAYOUT).set(key, layout);
  });
}

/** Removes the contents of a metamodel. */
export function removeContents(doc: Doc, key: string): void {
  for (const name of [PACKAGE, CLASSIFIERS, UML_LAYOUT]) {
    const map = doc.getMap(name);
    if (map.has(key)) {
      map.delete(key);
    }
  }
}

/** Whether a metamodel has contents. */
export function hasContents(doc: Doc, key: string): boolean {
  return doc.getMap(PACKAGE).get(key) instanceof Y.Map;
}

/** The keys of the metamodels with contents, also of those that lack some of the three entries. */
export function contentKeys(doc: Doc): Set<string> {
  return new Set([PACKAGE, CLASSIFIERS, UML_LAYOUT].flatMap((name) => [...doc.getMap(name).keys()]));
}

/**
 * The keys of the metamodels whose contents the document should have: those that aren't deleted
 * and whose project copy the backend has, so their ecore can be loaded.
 */
export function liveModelKeys(doc: Doc): string[] {
  const keys: string[] = [];
  for (const [key, model] of doc.getMap(MODELS).entries()) {
    if (
      model instanceof Y.Map &&
      model.get('softDeleted' satisfies keyof ModelFields) !== true &&
      model.get('permanentlyDeleted' satisfies keyof ModelFields) !== true &&
      typeof model.get('projectMetaModelId' satisfies keyof ModelFields) === 'number'
    ) {
      keys.push(key);
    }
  }
  return keys;
}

/**
 * The keys of the metamodels whose contents the server saves: those of {@link liveModelKeys} that
 * have contents and are editable.
 */
export function savableModelKeys(doc: Doc): string[] {
  return liveModelKeys(doc).filter((key) => {
    const ecorePackage = doc.getMap(PACKAGE).get(key);
    return ecorePackage instanceof Y.Map && ecorePackage.get('editable' satisfies keyof PackageFields) === true;
  });
}

/** The library IDs of a project's metamodels that aren't removed, as keys of the document. */
export function projectModelKeys(project: ProjectDetails): string[] {
  return (project.metaModels ?? [])
    .map((metaModel) => metaModel.sourceId)
    .filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id >= 0)
    .map(String);
}

/**
 * The class positions of a metamodel stored in the project's layout, by class name. Entries that
 * aren't positions are left out.
 */
export function storedPositions(layout: unknown, key: string): Map<string, Position> {
  const positions = new Map<string, Position>();
  const byModel = isObject(layout) ? layout[STORED_UML_LAYOUT] : undefined;
  const stored = isObject(byModel) ? byModel[key] : undefined;
  for (const [name, value] of isObject(stored) ? Object.entries(stored) : []) {
    if (isPosition(value)) {
      positions.set(name, { x: value.x, y: value.y });
    }
  }
  return positions;
}

/**
 * The class positions of a metamodel in the document, by class name. Deleted classes are left
 * out. Of classes with the same name, the first wins.
 */
export function positionsByName(doc: Doc, key: string): Map<string, Position> {
  const positions = new Map<string, Position>();
  const classifiers = doc.getMap(CLASSIFIERS).get(key);
  const layout = doc.getMap(UML_LAYOUT).get(key);
  if (!(classifiers instanceof Y.Map) || !(layout instanceof Y.Map)) {
    return positions;
  }
  for (const [id, position] of layout.entries()) {
    const classifier = classifiers.get(id);
    if (!(classifier instanceof Y.Map) || classifier.get('softDeleted') === true) {
      continue;
    }
    const name = classifier.get('name');
    if (typeof name === 'string' && isPosition(position) && !positions.has(name)) {
      positions.set(name, { x: position.x, y: position.y });
    }
  }
  return positions;
}

/**
 * The class positions to store in the project's layout (under {@link STORED_UML_LAYOUT}), by
 * library metamodel ID and class name: those in the document for metamodels with contents, and the
 * `stored` ones for the other metamodels the document has, e.g. removed ones or those whose
 * contents couldn't be loaded. Metamodels without positions, and those the document no longer has,
 * are left out.
 */
export function umlLayoutToStore(doc: Doc, stored: unknown): Record<string, Record<string, Position>> {
  const result: Record<string, Record<string, Position>> = {};
  for (const key of doc.getMap(MODELS).keys()) {
    let positions: Record<string, unknown> | undefined;
    if (hasContents(doc, key)) {
      positions = Object.fromEntries(positionsByName(doc, key));
    } else if (isObject(stored) && isObject(stored[key])) {
      positions = stored[key];
    }
    if (positions !== undefined && Object.keys(positions).length > 0) {
      result[key] = positions as Record<string, Position>;
    }
  }
  return result;
}

/**
 * Reads the contents of a metamodel back into the form `writeEcore` takes, with the classifiers in
 * the order of the document. Returns `undefined` if the metamodel has no contents. Values that
 * aren't of the expected type are read as empty, e.g. a name that isn't a string as `''`.
 */
export function readContents(doc: Doc, key: string): EcoreModel | undefined {
  const ecorePackage = doc.getMap(PACKAGE).get(key);
  if (!(ecorePackage instanceof Y.Map)) {
    return undefined;
  }
  const classifiers = doc.getMap(CLASSIFIERS).get(key);
  return {
    package: {
      name: text(ecorePackage.get('name')),
      nsURI: text(ecorePackage.get('nsURI')),
      nsPrefix: text(ecorePackage.get('nsPrefix')),
      ...readExtras(ecorePackage),
    },
    classifiers:
      classifiers instanceof Y.Map
        ? [...classifiers.entries()]
            .filter((entry): entry is [string, YMap<unknown>] => entry[1] instanceof Y.Map)
            .map(([id, classifier]) => readClassifier(id, classifier))
        : [],
  };
}

function classifierMap(classifier: Classifier): YMap<unknown> {
  return yMap<ClassifierFields>({
    kind: classifier.kind,
    name: classifier.name,
    description: new Y.Text(classifier.description),
    abstract: classifier.abstract,
    interface: classifier.interface,
    supertypes: classifier.supertypes.map(ref),
    attributes: yArray(classifier.attributes.map(attributeMap)),
    references: yArray(classifier.references.map(referenceMap)),
    operations: yArray(classifier.operations.map(operationMap)),
    literals: yArray(classifier.literals.map(literalMap)),
    softDeleted: classifier.softDeleted,
    softDeletedVia: null,
    ...extras(classifier),
  });
}

function attributeMap(attribute: Attribute): YMap<unknown> {
  return yMap<AttributeFields>({
    id: attribute.id,
    name: attribute.name,
    type: nullableRef(attribute.type),
    lower: attribute.lower,
    upper: attribute.upper,
    description: new Y.Text(attribute.description),
    softDeleted: attribute.softDeleted,
    softDeletedVia: null,
    ...extras(attribute),
  });
}

function referenceMap(reference: Reference): YMap<unknown> {
  return yMap<ReferenceFields>({
    id: reference.id,
    name: reference.name,
    target: nullableRef(reference.target),
    containment: reference.containment,
    opposite: nullableRef(reference.opposite),
    lower: reference.lower,
    upper: reference.upper,
    description: new Y.Text(reference.description),
    softDeleted: reference.softDeleted,
    softDeletedVia: null,
    ...extras(reference),
  });
}

function operationMap(operation: Operation): YMap<unknown> {
  return yMap<OperationFields>({
    id: operation.id,
    name: operation.name,
    returnType: nullableRef(operation.returnType),
    parameters: operation.parameters.map((parameter) => ({
      id: parameter.id,
      name: parameter.name,
      type: nullableRef(parameter.type),
      lower: parameter.lower,
      upper: parameter.upper,
      ...extras(parameter),
    })),
    lower: operation.lower,
    upper: operation.upper,
    description: new Y.Text(operation.description),
    softDeleted: operation.softDeleted,
    softDeletedVia: null,
    ...extras(operation),
  });
}

function literalMap(literal: Literal): YMap<unknown> {
  return yMap<LiteralFields>({
    id: literal.id,
    name: literal.name,
    value: literal.value,
    softDeleted: literal.softDeleted,
    softDeletedVia: null,
    ...extras(literal),
  });
}

function readClassifier(id: string, classifier: YMap<unknown>): Classifier {
  const kind = classifier.get('kind');
  return {
    id,
    kind: kind === 'enum' || kind === 'dataType' ? kind : 'class',
    name: text(classifier.get('name')),
    description: text(classifier.get('description')),
    abstract: classifier.get('abstract') === true,
    interface: classifier.get('interface') === true,
    supertypes: list(classifier.get('supertypes'))
      .map(readRef)
      .filter((value): value is ElementRef => value !== null),
    attributes: members(classifier.get('attributes')).map(
      (attribute): Attribute => ({
        id: text(attribute.get('id')),
        name: text(attribute.get('name')),
        type: readRef(attribute.get('type')),
        description: text(attribute.get('description')),
        softDeleted: attribute.get('softDeleted') === true,
        ...readBounds(attribute),
        ...readExtras(attribute),
      }),
    ),
    references: members(classifier.get('references')).map(
      (reference): Reference => ({
        id: text(reference.get('id')),
        name: text(reference.get('name')),
        target: readRef(reference.get('target')),
        containment: reference.get('containment') === true,
        opposite: readRef(reference.get('opposite')),
        description: text(reference.get('description')),
        softDeleted: reference.get('softDeleted') === true,
        ...readBounds(reference),
        ...readExtras(reference),
      }),
    ),
    operations: members(classifier.get('operations')).map(
      (operation): Operation => ({
        id: text(operation.get('id')),
        name: text(operation.get('name')),
        returnType: readRef(operation.get('returnType')),
        parameters: list(operation.get('parameters')).filter(isObject).map(readParameter),
        description: text(operation.get('description')),
        softDeleted: operation.get('softDeleted') === true,
        ...readBounds(operation),
        ...readExtras(operation),
      }),
    ),
    literals: members(classifier.get('literals')).map(
      (literal): Literal => ({
        id: text(literal.get('id')),
        name: text(literal.get('name')),
        value: number(literal.get('value'), 0),
        softDeleted: literal.get('softDeleted') === true,
        ...readExtras(literal),
      }),
    ),
    softDeleted: classifier.get('softDeleted') === true,
    ...readExtras(classifier),
  };
}

function readParameter(parameter: Record<string, unknown>): Parameter {
  return {
    id: text(parameter.id),
    name: text(parameter.name),
    type: readRef(parameter.type),
    lower: number(parameter.lower, 0),
    upper: number(parameter.upper, 1),
    extraAttributes: list(parameter.extraAttributes).filter(isAttribute),
    extraChildren: list(parameter.extraChildren).filter(isElement),
  };
}

function readBounds(member: YMap<unknown>): { lower: number; upper: number } {
  return { lower: number(member.get('lower'), 0), upper: number(member.get('upper'), 1) };
}

function readExtras(element: YMap<unknown>): Extras {
  return {
    extraAttributes: list(element.get('extraAttributes')).filter(isAttribute),
    extraChildren: list(element.get('extraChildren')).filter(isElement),
  };
}

function readRef(value: unknown): ElementRef | null {
  if (!isObject(value)) {
    return null;
  }
  if (value.kind === 'local' && typeof value.id === 'string') {
    return { kind: 'local', id: value.id, fallback: text(value.fallback) };
  }
  if (value.kind === 'external' && typeof value.href === 'string') {
    return { kind: 'external', href: value.href };
  }
  return null;
}

/** The `Y.Map`s of a member list; anything else in it is skipped. */
function members(value: unknown): YMap<unknown>[] {
  return value instanceof Y.Array
    ? value.toArray().filter((member): member is YMap<unknown> => member instanceof Y.Map)
    : [];
}

/** A copy of a reference as plain JSON, without fields `undefined` would add. */
function ref(value: ElementRef): ElementRef {
  return value.kind === 'local'
    ? { kind: 'local', id: value.id, fallback: value.fallback }
    : { kind: 'external', href: value.href };
}

function nullableRef(value: ElementRef | null): ElementRef | null {
  return value === null ? null : ref(value);
}

/** Copies of the extras as plain JSON. */
function extras(element: Extras): Extras {
  return {
    extraAttributes: element.extraAttributes.map(({ name, value }) => ({ name, value })),
    extraChildren: element.extraChildren.map(copyElement),
  };
}

function copyElement(element: XmlElement): XmlElement {
  return {
    name: element.name,
    attributes: element.attributes.map(({ name, value }) => ({ name, value })),
    children: element.children.map(copyElement),
  };
}

function yMap<T>(fields: T): YMap<unknown> {
  return new Y.Map<unknown>(Object.entries(fields as Record<string, unknown>));
}

function yArray(items: YMap<unknown>[]): YArray<YMap<unknown>> {
  const array = new Y.Array<YMap<unknown>>();
  array.push(items);
  return array;
}

function text(value: unknown): string {
  if (value instanceof Y.Text) {
    return value.toJSON();
  }
  return typeof value === 'string' ? value : '';
}

function number(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isAttribute(value: unknown): value is { name: string; value: string } {
  return isObject(value) && typeof value.name === 'string' && typeof value.value === 'string';
}

function isElement(value: unknown): value is XmlElement {
  return (
    isObject(value) &&
    typeof value.name === 'string' &&
    Array.isArray(value.attributes) &&
    value.attributes.every(isAttribute) &&
    Array.isArray(value.children) &&
    value.children.every(isElement)
  );
}

function isPosition(value: unknown): value is Position {
  return (
    isObject(value) &&
    typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y)
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
