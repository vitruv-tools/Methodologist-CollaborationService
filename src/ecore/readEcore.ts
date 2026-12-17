import type {
  Attribute,
  Bounds,
  Classifier,
  ClassifierKind,
  EcoreModel,
  EcorePackage,
  ElementRef,
  Literal,
  Operation,
  Parameter,
  Reference,
} from './model.js';
import { attributeOf, parseXml, XmlError, type XmlAttribute, type XmlElement } from './xml.js';

export const ECORE_NAMESPACE = 'http://www.eclipse.org/emf/2002/Ecore';
export const XSI_NAMESPACE = 'http://www.w3.org/2001/XMLSchema-instance';
/** The annotation source of the GenModel; its `documentation` detail is an element's description. */
export const GENMODEL_ANNOTATION_SOURCE = 'http://www.eclipse.org/emf/2002/GenModel';

/** Elements that make a metamodel generic; the entries can't represent them. */
const GENERIC_ELEMENTS = new Set([
  'eGenericType',
  'eTypeParameters',
  'eGenericSuperTypes',
  'eGenericExceptions',
]);

/** The text isn't an ecore file with one package as its root. */
export class EcoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EcoreError';
  }
}

export interface ReadEcoreResult extends EcoreModel {
  /**
   * Why the metamodel can't be edited as entries without losing something, e.g. `sub-packages`;
   * empty if it can. Such a metamodel can be shown, but must not be written back.
   */
  unsupported: string[];
}

export interface ReadEcoreOptions {
  /** Creates the ID of every element; defaults to `crypto.randomUUID()`. */
  newId?: () => string;
}

/**
 * Splits an ecore file into its package and classifiers with their members. Every element gets a
 * new ID, and references to classifiers or references of the same metamodel are turned into IDs.
 * IDs are given classifier by classifier, and within one in a fixed order (attributes, references,
 * operations, literals), so reading the same metamodel twice with the same `newId` gives the same
 * IDs.
 *
 * @throws EcoreError if the text isn't XML, or its root isn't a single `ecore:EPackage`
 */
export function readEcore(text: string, options: ReadEcoreOptions = {}): ReadEcoreResult {
  let root: XmlElement;
  try {
    root = parseXml(text);
  } catch (error) {
    if (error instanceof XmlError) {
      throw new EcoreError(`The ecore file is not valid XML: ${error.message}`);
    }
    throw error;
  }
  if (root.name !== 'ecore:EPackage') {
    throw new EcoreError(`The root of an ecore file must be ecore:EPackage, not ${root.name}`);
  }
  const reader = new EcoreReader(options.newId ?? (() => crypto.randomUUID()));
  return reader.read(root);
}

/** A classifier while it is read, with the elements whose references are resolved last. */
interface PendingClassifier {
  classifier: Classifier;
  element: XmlElement;
  attributes: [Attribute, XmlElement][];
  references: [Reference, XmlElement][];
  operations: [Operation, XmlElement, [Parameter, XmlElement][]][];
}

class EcoreReader {
  private readonly unsupported = new Set<string>();
  private readonly classifiersByName = new Map<string, Classifier>();
  private readonly referencesByPath = new Map<string, Reference>();

  constructor(private readonly newId: () => string) {}

  read(root: XmlElement): ReadEcoreResult {
    this.checkNamespaces(root);
    this.checkGenerics(root);

    const { known, extraAttributes } = splitAttributes(root, ['name', 'nsURI', 'nsPrefix']);
    const { pending, extraChildren } = this.readPackageChildren(root);
    this.indexNames(pending);
    pending.forEach((entry) => this.resolve(entry));

    const ecorePackage: EcorePackage = {
      name: known.get('name') ?? '',
      nsURI: known.get('nsURI') ?? '',
      nsPrefix: known.get('nsPrefix') ?? '',
      extraAttributes,
      extraChildren,
    };
    return {
      package: ecorePackage,
      classifiers: pending.map(({ classifier }) => classifier),
      unsupported: [...this.unsupported],
    };
  }

  /** Reads the package's classifiers; everything else stays as it is. */
  private readPackageChildren(root: XmlElement): {
    pending: PendingClassifier[];
    extraChildren: XmlElement[];
  } {
    const pending: PendingClassifier[] = [];
    const extraChildren: XmlElement[] = [];
    for (const child of root.children) {
      const classifier = child.name === 'eClassifiers' ? this.readClassifier(child) : undefined;
      if (classifier) {
        pending.push(classifier);
        continue;
      }
      if (child.name === 'eSubpackages') {
        this.unsupported.add('sub-packages');
      }
      extraChildren.push(child);
    }
    return { pending, extraChildren };
  }

  /**
   * Indexes classifiers by name and references by path (`Class/reference`), the way the ecore
   * refers to them. If two share a name, the first one counts.
   */
  private indexNames(pending: PendingClassifier[]): void {
    for (const { classifier, references } of pending) {
      setIfAbsent(this.classifiersByName, classifier.name, classifier);
      for (const [reference] of references) {
        setIfAbsent(this.referencesByPath, `${classifier.name}/${reference.name}`, reference);
      }
    }
  }

  /** Requires the usual prefixes, which {@link writeEcore} writes. */
  private checkNamespaces(root: XmlElement): void {
    if (attributeOf(root, 'xmlns:ecore') !== ECORE_NAMESPACE) {
      this.unsupported.add(`the prefix ecore not bound to ${ECORE_NAMESPACE}`);
    }
    const xsi = attributeOf(root, 'xmlns:xsi');
    if (xsi !== undefined && xsi !== XSI_NAMESPACE) {
      this.unsupported.add(`the prefix xsi not bound to ${XSI_NAMESPACE}`);
    }
  }

  private checkGenerics(element: XmlElement): void {
    if (GENERIC_ELEMENTS.has(element.name)) {
      this.unsupported.add('generic types');
      return;
    }
    element.children.forEach((child) => this.checkGenerics(child));
  }

  /** Reads a classifier, or returns `undefined` for an unknown kind, which stays as it is. */
  private readClassifier(element: XmlElement): PendingClassifier | undefined {
    const kind = classifierKind(attributeOf(element, 'xsi:type'));
    if (!kind) {
      this.unsupported.add(`classifiers of type ${attributeOf(element, 'xsi:type') ?? '(none)'}`);
      return undefined;
    }
    const { known, extraAttributes } = splitAttributes(element, [
      'xsi:type',
      'name',
      ...(kind === 'class' ? ['abstract', 'interface', 'eSuperTypes'] : []),
    ]);
    const { description, rest } = takeDescription(element.children);

    const byName = (name: string) => rest.filter((child) => child.name === name);
    const features = kind === 'class' ? byName('eStructuralFeatures') : [];
    const featuresOfType = (type: string) =>
      features.filter((child) => localType(attributeOf(child, 'xsi:type')) === type);
    const handled = new Set<XmlElement>();
    const take = (elements: XmlElement[]) => {
      elements.forEach((child) => handled.add(child));
      return elements;
    };

    const classifier: Classifier = {
      id: this.newId(),
      kind,
      name: known.get('name') ?? '',
      description,
      abstract: known.get('abstract') === 'true',
      interface: known.get('interface') === 'true',
      supertypes: [],
      attributes: [],
      references: [],
      operations: [],
      literals: [],
      softDeleted: false,
      extraAttributes,
      extraChildren: [],
    };
    const attributes = take(featuresOfType('EAttribute')).map(
      (child) => [this.readAttribute(child), child] as [Attribute, XmlElement],
    );
    const references = take(featuresOfType('EReference')).map(
      (child) => [this.readReference(child), child] as [Reference, XmlElement],
    );
    const operations = take(kind === 'class' ? byName('eOperations') : []).map((child) =>
      this.readOperation(child),
    );
    classifier.literals = take(kind === 'enum' ? byName('eLiterals') : []).map((child) =>
      this.readLiteral(child),
    );
    for (const feature of features) {
      if (!handled.has(feature)) {
        this.unsupported.add(
          `structural features of type ${attributeOf(feature, 'xsi:type') ?? '(none)'}`,
        );
      }
    }
    classifier.attributes = attributes.map(([attribute]) => attribute);
    classifier.references = references.map(([reference]) => reference);
    classifier.operations = operations.map(([operation]) => operation);
    classifier.extraChildren = rest.filter((child) => !handled.has(child));
    return { classifier, element, attributes, references, operations };
  }

  private readAttribute(element: XmlElement): Attribute {
    const { known, extraAttributes } = splitAttributes(element, [
      'xsi:type',
      'name',
      'lowerBound',
      'upperBound',
      'eType',
    ]);
    const { description, rest } = takeDescription(element.children);
    return {
      id: this.newId(),
      name: known.get('name') ?? '',
      type: null,
      ...this.readBounds(known),
      description,
      softDeleted: false,
      extraAttributes,
      extraChildren: rest,
    };
  }

  private readReference(element: XmlElement): Reference {
    const { known, extraAttributes } = splitAttributes(element, [
      'xsi:type',
      'name',
      'lowerBound',
      'upperBound',
      'eType',
      'containment',
      'eOpposite',
    ]);
    const { description, rest } = takeDescription(element.children);
    return {
      id: this.newId(),
      name: known.get('name') ?? '',
      target: null,
      ...this.readBounds(known),
      containment: known.get('containment') === 'true',
      opposite: null,
      description,
      softDeleted: false,
      extraAttributes,
      extraChildren: rest,
    };
  }

  private readOperation(element: XmlElement): [Operation, XmlElement, [Parameter, XmlElement][]] {
    const { known, extraAttributes } = splitAttributes(element, [
      'name',
      'lowerBound',
      'upperBound',
      'eType',
    ]);
    const { description, rest } = takeDescription(element.children);
    const operation: Operation = {
      id: this.newId(),
      name: known.get('name') ?? '',
      returnType: null,
      ...this.readBounds(known),
      parameters: [],
      description,
      softDeleted: false,
      extraAttributes,
      extraChildren: [],
    };
    const parameterElements = rest.filter((child) => child.name === 'eParameters');
    const parameters = parameterElements.map(
      (child) => [this.readParameter(child), child] as [Parameter, XmlElement],
    );
    operation.parameters = parameters.map(([parameter]) => parameter);
    operation.extraChildren = rest.filter((child) => child.name !== 'eParameters');
    return [operation, element, parameters];
  }

  private readParameter(element: XmlElement): Parameter {
    const { known, extraAttributes } = splitAttributes(element, [
      'name',
      'lowerBound',
      'upperBound',
      'eType',
    ]);
    return {
      id: this.newId(),
      name: known.get('name') ?? '',
      type: null,
      ...this.readBounds(known),
      extraAttributes,
      extraChildren: element.children,
    };
  }

  private readLiteral(element: XmlElement): Literal {
    const { known, extraAttributes } = splitAttributes(element, ['name', 'value']);
    return {
      id: this.newId(),
      name: known.get('name') ?? '',
      value: this.readInteger(known.get('value'), 0),
      softDeleted: false,
      extraAttributes,
      extraChildren: element.children,
    };
  }

  private readBounds(known: Map<string, string>): Bounds {
    return {
      lower: this.readInteger(known.get('lowerBound'), 0),
      upper: this.readInteger(known.get('upperBound'), 1),
    };
  }

  private readInteger(value: string | undefined, defaultValue: number): number {
    if (value === undefined) {
      return defaultValue;
    }
    const number = Number(value.trim());
    if (value.trim() === '' || !Number.isInteger(number)) {
      this.unsupported.add(`the number "${value}"`);
      return defaultValue;
    }
    return number;
  }

  /** Turns the names in references into IDs, now that all classifiers and references exist. */
  private resolve(entry: PendingClassifier): void {
    const { classifier, element } = entry;
    if (classifier.kind === 'class') {
      classifier.supertypes = splitReferenceList(attributeOf(element, 'eSuperTypes')).map((href) =>
        this.classifierRef(href),
      );
    }
    for (const [attribute, child] of entry.attributes) {
      attribute.type = this.optionalClassifierRef(attributeOf(child, 'eType'));
    }
    for (const [reference, child] of entry.references) {
      reference.target = this.optionalClassifierRef(attributeOf(child, 'eType'));
      const opposite = attributeOf(child, 'eOpposite');
      reference.opposite = opposite === undefined ? null : this.referenceRef(opposite);
    }
    for (const [operation, child, parameters] of entry.operations) {
      operation.returnType = this.optionalClassifierRef(attributeOf(child, 'eType'));
      for (const [parameter, parameterElement] of parameters) {
        parameter.type = this.optionalClassifierRef(attributeOf(parameterElement, 'eType'));
      }
    }
  }

  private optionalClassifierRef(href: string | undefined): ElementRef | null {
    return href === undefined ? null : this.classifierRef(href);
  }

  private classifierRef(href: string): ElementRef {
    const name = /^#\/\/([^/\s]+)$/.exec(href)?.[1];
    const classifier = name === undefined ? undefined : this.classifiersByName.get(name);
    return classifier
      ? { kind: 'local', id: classifier.id, fallback: classifier.name }
      : { kind: 'external', href };
  }

  private referenceRef(href: string): ElementRef {
    const path = /^#\/\/([^/\s]+\/[^/\s]+)$/.exec(href)?.[1];
    const reference = path === undefined ? undefined : this.referencesByPath.get(path);
    return reference && path
      ? { kind: 'local', id: reference.id, fallback: path }
      : { kind: 'external', href };
  }
}

function classifierKind(type: string | undefined): ClassifierKind | undefined {
  switch (localType(type)) {
    case 'EClass':
      return 'class';
    case 'EEnum':
      return 'enum';
    case 'EDataType':
      return 'dataType';
    default:
      return undefined;
  }
}

/** The type of an `xsi:type` without its prefix, e.g. `EClass` for `ecore:EClass`. */
function localType(type: string | undefined): string | undefined {
  if (!type?.startsWith('ecore:')) {
    return undefined;
  }
  return type.slice('ecore:'.length);
}

function setIfAbsent<V>(map: Map<string, V>, key: string, value: V): void {
  if (!map.has(key)) {
    map.set(key, value);
  }
}

/** Separates the attributes the entries model from the ones kept unchanged. */
function splitAttributes(
  element: XmlElement,
  knownNames: string[],
): { known: Map<string, string>; extraAttributes: XmlAttribute[] } {
  const known = new Map<string, string>();
  const extraAttributes: XmlAttribute[] = [];
  for (const attribute of element.attributes) {
    if (knownNames.includes(attribute.name)) {
      known.set(attribute.name, attribute.value);
    } else {
      extraAttributes.push(attribute);
    }
  }
  return { known, extraAttributes };
}

/**
 * Takes the description out of an element's children: the `documentation` detail of its GenModel
 * annotation. The annotation stays if it has other details, e.g. an operation's `body`.
 */
export function takeDescription(children: XmlElement[]): {
  description: string;
  rest: XmlElement[];
} {
  const index = children.findIndex(isGenModelAnnotation);
  if (index < 0) {
    return { description: '', rest: children };
  }
  const annotation = children[index];
  const detail = annotation.children.find(isDocumentationDetail);
  if (!detail) {
    return { description: '', rest: children };
  }
  const remaining = annotation.children.filter((child) => child !== detail);
  const keepsAnnotation = remaining.length > 0 || annotation.attributes.length > 1;
  const rest = [...children];
  if (keepsAnnotation) {
    rest[index] = { ...annotation, children: remaining };
  } else {
    rest.splice(index, 1);
  }
  return { description: attributeOf(detail, 'value') ?? '', rest };
}

export function isGenModelAnnotation(element: XmlElement): boolean {
  return (
    element.name === 'eAnnotations' &&
    attributeOf(element, 'source') === GENMODEL_ANNOTATION_SOURCE
  );
}

function isDocumentationDetail(element: XmlElement): boolean {
  return element.name === 'details' && attributeOf(element, 'key') === 'documentation';
}

/**
 * Splits a list of references like `#//A #//B`. A reference to another file may start with its
 * type, e.g. `ecore:EClass other.ecore#//C`, which belongs to the reference after it.
 */
function splitReferenceList(value: string | undefined): string[] {
  const tokens = value?.trim().split(/\s+/).filter(Boolean) ?? [];
  const references: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    const isTypePrefix = !token.includes('#') && token.includes(':') && i + 1 < tokens.length;
    if (isTypePrefix) {
      references.push(`${token} ${tokens[i + 1]}`);
      i++;
    } else {
      references.push(token);
    }
  }
  return references;
}
