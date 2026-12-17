import type {
  Attribute,
  Bounds,
  Classifier,
  EcoreModel,
  ElementRef,
  Literal,
  Operation,
  Parameter,
  Reference,
} from './model.js';
import {
  ECORE_NAMESPACE,
  GENMODEL_ANNOTATION_SOURCE,
  isGenModelAnnotation,
  XSI_NAMESPACE,
} from './readEcore.js';
import { serializeXml, type XmlAttribute, type XmlElement } from './xml.js';

/** Namespace declarations an ecore file needs, added if the package doesn't have them. */
const REQUIRED_ROOT_ATTRIBUTES: XmlAttribute[] = [
  { name: 'xmi:version', value: '2.0' },
  // An XML namespace name: an identifier that must be exactly this, never fetched over the network.
  { name: 'xmlns:xmi', value: 'http://www.omg.org/XMI' }, // NOSONAR
  { name: 'xmlns:xsi', value: XSI_NAMESPACE },
  { name: 'xmlns:ecore', value: ECORE_NAMESPACE },
];

const CLASSIFIER_TYPES = { class: 'ecore:EClass', enum: 'ecore:EEnum', dataType: 'ecore:EDataType' };

/**
 * Joins a package and its classifiers into an ecore file, the reverse of {@link readEcore}.
 *
 * - IDs are turned back into names: `#//Person` for a classifier, `#//Person/friends` for a
 *   reference. A reference to an element that no longer exists is written with its fallback path.
 * - Deleted classifiers and members (`softDeleted`) are left out. References to a deleted
 *   classifier are still written by its name, so the ecore shows them as broken.
 * - Attributes are written before references, so a class that mixed them gets them in this order.
 *
 * Must not be used for a metamodel {@link readEcore} reported as `unsupported`.
 */
export function writeEcore(model: EcoreModel): string {
  return serializeXml(new EcoreWriter(model).writePackage());
}

class EcoreWriter {
  private readonly classifiersById = new Map<string, Classifier>();
  private readonly referencePathsById = new Map<string, string>();

  constructor(private readonly model: EcoreModel) {
    for (const classifier of model.classifiers) {
      this.classifiersById.set(classifier.id, classifier);
      for (const reference of classifier.references) {
        this.referencePathsById.set(reference.id, `${classifier.name}/${reference.name}`);
      }
    }
  }

  writePackage(): XmlElement {
    const ecorePackage = this.model.package;
    const missing = REQUIRED_ROOT_ATTRIBUTES.filter(
      (required) => !ecorePackage.extraAttributes.some(({ name }) => name === required.name),
    );
    const { annotations, others } = splitAnnotations(ecorePackage.extraChildren);
    return {
      name: 'ecore:EPackage',
      attributes: [
        ...missing,
        ...ecorePackage.extraAttributes,
        ...attributes({
          name: ecorePackage.name,
          nsURI: ecorePackage.nsURI,
          nsPrefix: ecorePackage.nsPrefix,
        }),
      ],
      children: [
        ...annotations,
        ...live(this.model.classifiers).map((classifier) => this.writeClassifier(classifier)),
        ...others,
      ],
    };
  }

  private writeClassifier(classifier: Classifier): XmlElement {
    const isClass = classifier.kind === 'class';
    const supertypes = classifier.supertypes.map((ref) => this.classifierHref(ref));
    const { annotations, others } = splitAnnotations(
      withDescription(classifier.extraChildren, classifier.description),
    );
    return {
      name: 'eClassifiers',
      attributes: [
        ...attributes({
          'xsi:type': CLASSIFIER_TYPES[classifier.kind],
          name: classifier.name,
          abstract: isClass && classifier.abstract ? 'true' : undefined,
          interface: isClass && classifier.interface ? 'true' : undefined,
          eSuperTypes: isClass && supertypes.length > 0 ? supertypes.join(' ') : undefined,
        }),
        ...classifier.extraAttributes,
      ],
      children: [
        ...annotations,
        ...(isClass ? live(classifier.operations).map((op) => this.writeOperation(op)) : []),
        ...(isClass ? live(classifier.attributes).map((a) => this.writeAttribute(a)) : []),
        ...(isClass ? live(classifier.references).map((r) => this.writeReference(r)) : []),
        ...(classifier.kind === 'enum' ? live(classifier.literals).map(writeLiteral) : []),
        ...others,
      ],
    };
  }

  private writeAttribute(attribute: Attribute): XmlElement {
    return {
      name: 'eStructuralFeatures',
      attributes: [
        ...attributes({
          'xsi:type': 'ecore:EAttribute',
          name: attribute.name,
          ...bounds(attribute),
          eType: this.optionalClassifierHref(attribute.type),
        }),
        ...attribute.extraAttributes,
      ],
      children: withDescription(attribute.extraChildren, attribute.description),
    };
  }

  private writeReference(reference: Reference): XmlElement {
    return {
      name: 'eStructuralFeatures',
      attributes: [
        ...attributes({
          'xsi:type': 'ecore:EReference',
          name: reference.name,
          ...bounds(reference),
          eType: this.optionalClassifierHref(reference.target),
          containment: reference.containment ? 'true' : undefined,
          eOpposite: reference.opposite ? this.referenceHref(reference.opposite) : undefined,
        }),
        ...reference.extraAttributes,
      ],
      children: withDescription(reference.extraChildren, reference.description),
    };
  }

  private writeOperation(operation: Operation): XmlElement {
    const { annotations, others } = splitAnnotations(
      withDescription(operation.extraChildren, operation.description),
    );
    return {
      name: 'eOperations',
      attributes: [
        ...attributes({
          name: operation.name,
          ...bounds(operation),
          eType: this.optionalClassifierHref(operation.returnType),
        }),
        ...operation.extraAttributes,
      ],
      children: [
        ...annotations,
        ...operation.parameters.map((parameter) => this.writeParameter(parameter)),
        ...others,
      ],
    };
  }

  private writeParameter(parameter: Parameter): XmlElement {
    return {
      name: 'eParameters',
      attributes: [
        ...attributes({
          name: parameter.name,
          ...bounds(parameter),
          eType: this.optionalClassifierHref(parameter.type),
        }),
        ...parameter.extraAttributes,
      ],
      children: parameter.extraChildren,
    };
  }

  private optionalClassifierHref(ref: ElementRef | null): string | undefined {
    return ref ? this.classifierHref(ref) : undefined;
  }

  private classifierHref(ref: ElementRef): string {
    if (ref.kind === 'external') {
      return ref.href;
    }
    return `#//${this.classifiersById.get(ref.id)?.name ?? ref.fallback}`;
  }

  private referenceHref(ref: ElementRef): string {
    if (ref.kind === 'external') {
      return ref.href;
    }
    return `#//${this.referencePathsById.get(ref.id) ?? ref.fallback}`;
  }
}

function writeLiteral(literal: Literal): XmlElement {
  return {
    name: 'eLiterals',
    attributes: [
      ...attributes({
        name: literal.name,
        value: literal.value === 0 ? undefined : String(literal.value),
      }),
      ...literal.extraAttributes,
    ],
    children: literal.extraChildren,
  };
}

function live<T extends { softDeleted: boolean }>(elements: T[]): T[] {
  return elements.filter((element) => !element.softDeleted);
}

/** The bounds that differ from Ecore's defaults (`0..1`). */
function bounds({ lower, upper }: Bounds): Record<string, string | undefined> {
  return {
    lowerBound: lower === 0 ? undefined : String(lower),
    upperBound: upper === 1 ? undefined : String(upper),
  };
}

/** The given attributes in order, without the `undefined` ones. */
function attributes(values: Record<string, string | undefined>): XmlAttribute[] {
  return Object.entries(values)
    .filter((entry): entry is [string, string] => entry[1] !== undefined)
    .map(([name, value]) => ({ name, value }));
}

/** Annotations come first in an ecore element; everything else the entries don't model, last. */
function splitAnnotations(children: XmlElement[]): {
  annotations: XmlElement[];
  others: XmlElement[];
} {
  return {
    annotations: children.filter((child) => child.name === 'eAnnotations'),
    others: children.filter((child) => child.name !== 'eAnnotations'),
  };
}

/** Puts a description into the GenModel annotation, which is created if there is none. */
function withDescription(children: XmlElement[], description: string): XmlElement[] {
  if (description === '') {
    return children;
  }
  const detail: XmlElement = {
    name: 'details',
    attributes: [
      { name: 'key', value: 'documentation' },
      { name: 'value', value: description },
    ],
    children: [],
  };
  const index = children.findIndex(isGenModelAnnotation);
  if (index < 0) {
    const annotation: XmlElement = {
      name: 'eAnnotations',
      attributes: [{ name: 'source', value: GENMODEL_ANNOTATION_SOURCE }],
      children: [detail],
    };
    return [annotation, ...children];
  }
  const result = [...children];
  result[index] = { ...children[index], children: [detail, ...children[index].children] };
  return result;
}
