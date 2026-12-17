/**
 * A metamodel split into entries, as the shared document keeps it (#636): the package, and every
 * classifier with its members as separate entries with permanent IDs. {@link readEcore} creates it
 * from an ecore file and {@link writeEcore} joins it back.
 *
 * - Supertypes, types and reference targets point to IDs, so renaming a classifier changes nothing
 *   else. IDs aren't stored in the ecore; it keeps names, and every read creates new IDs.
 * - What the UML panel doesn't edit is kept in `extraAttributes` and `extraChildren` and written
 *   back unchanged, e.g. `ordered`, `defaultValueLiteral`, `instanceClassName` or annotations.
 * - Deleted entries (`softDeleted`) stay in the document but are left out of the ecore.
 */

import type { XmlAttribute, XmlElement } from './xml.js';

/** The parts of an ecore element the entries don't model, written back unchanged. */
export interface Extras {
  extraAttributes: XmlAttribute[];
  extraChildren: XmlElement[];
}

/**
 * A reference to an element of the same metamodel, by ID, or to anything else as written in the
 * ecore, e.g. `ecore:EDataType http://www.eclipse.org/emf/2002/Ecore#//EString`.
 */
export type ElementRef =
  | {
      kind: 'local';
      id: string;
      /**
       * The path of the element when the ecore was read, e.g. `Person` or `Person/friends`. It is
       * written instead if the element no longer exists, so the reference shows up as broken.
       */
      fallback: string;
    }
  | { kind: 'external'; href: string };

export interface Bounds {
  /** `0` if unset. */
  lower: number;
  /** `1` if unset; `-1` is unbounded. */
  upper: number;
}

export interface EcorePackage extends Extras {
  name: string;
  nsURI: string;
  nsPrefix: string;
}

export type ClassifierKind = 'class' | 'enum' | 'dataType';

export interface Classifier extends Extras {
  id: string;
  kind: ClassifierKind;
  name: string;
  /** The GenModel documentation; empty if there is none. */
  description: string;
  /** Classes only. */
  abstract: boolean;
  /** Classes only. */
  interface: boolean;
  /** Classes only. */
  supertypes: ElementRef[];
  /** Classes only. */
  attributes: Attribute[];
  /** Classes only. */
  references: Reference[];
  /** Classes only. */
  operations: Operation[];
  /** Enums only. */
  literals: Literal[];
  softDeleted: boolean;
}

export interface Attribute extends Extras, Bounds {
  id: string;
  name: string;
  type: ElementRef | null;
  description: string;
  softDeleted: boolean;
}

export interface Reference extends Extras, Bounds {
  id: string;
  name: string;
  target: ElementRef | null;
  containment: boolean;
  opposite: ElementRef | null;
  description: string;
  softDeleted: boolean;
}

export interface Operation extends Extras, Bounds {
  id: string;
  name: string;
  returnType: ElementRef | null;
  parameters: Parameter[];
  description: string;
  softDeleted: boolean;
}

export interface Parameter extends Extras, Bounds {
  id: string;
  name: string;
  type: ElementRef | null;
}

export interface Literal extends Extras {
  id: string;
  name: string;
  /** `0` if unset. */
  value: number;
  softDeleted: boolean;
}

export interface EcoreModel {
  package: EcorePackage;
  classifiers: Classifier[];
}
