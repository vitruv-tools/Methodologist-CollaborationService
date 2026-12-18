import type { Map as YMap, Text as YText } from 'yjs';

/**
 * Layout of a project's shared Yjs document (room `vsum:{id}`). The collaboration server fills it
 * from the backend and writes it back; the frontend will edit it. This file only names the parts
 * and their values, so both sides can use it with their own copy of Yjs.
 *
 * ```
 * models     metaModelId → { name, projectMetaModelId, ecoreFileId, genModelFileId, softDeleted, softDeletedVia, permanentlyDeleted? }
 * relations  key → { backendId, sourceId, targetId, reactionFileId, fineGranular, softDeleted, softDeletedVia }
 * views      key → { backendId, name, description, fileStorageId, metaModelIds, softDeleted, softDeletedVia }
 * layout     { metaModels: metaModelId → { x, y }, reactions: metaModelId → …, other stored keys }
 * status     { writebackError, epoch, publish, ruleSetsRevision }
 * ```
 *
 * - Each of `models`, `relations` and `views` is a `Y.Map` whose values are `Y.Map`s with the
 *   fields below, so that concurrent changes of different fields (a rename and a soft delete) are
 *   both kept. A field's value is replaced as a whole: one of two concurrent values wins.
 * - Metamodel IDs are the library IDs the backend's sync request expects: `sourceId` in `/details`,
 *   not `id`. IDs are numbers in fields and decimal strings (`String(id)`) as keys of `models`.
 * - Relations and views loaded from the backend are keyed by their backend ID as a string. New ones
 *   are keyed by a new UUID (`crypto.randomUUID()`), and the server fills in `backendId` after it
 *   wrote them back.
 * - Soft-deleted elements stay in the document. A soft-deleted metamodel is left out of the
 *   writeback, and the backend keeps it as removed, with the project's copy; so does a relation
 *   deleted together with a metamodel (`softDeletedVia`). Both are loaded again as soft-deleted, and
 *   restoring them brings back the backend's elements, with the same IDs and copies. Other
 *   soft-deleted elements (a relation or view deleted itself) are deleted in the backend, and
 *   restoring one after the writeback creates it again with a new backend ID.
 * - A client deletes a soft-deleted metamodel for good by setting `permanentlyDeleted`. The next
 *   writeback deletes it in the backend, with its copy and relations, and then the server removes it
 *   and its relations from the document.
 * - Only the server writes `status`, `backendId` and the IDs of the project's copy of a metamodel
 *   (`projectMetaModelId`, `ecoreFileId`, `genModelFileId`).
 * - A client change that adds a metamodel, or restores a deleted one, is written back right away
 *   instead of after the usual delay, so that the backend creates the project's copy and the
 *   server can fill in its IDs for the other users.
 * - When the backend changes a project outside the document (e.g. a version restore), the server
 *   applies the differences to the document as one change. The backend wins: changes not written
 *   back yet are dropped. Elements, fields and descriptions that didn't change stay as they are.
 * - The server writes back what it can read. A new element it can't read (e.g. a relation whose
 *   `sourceId` is the string `"2"`) is left out. If the backend already has such an element,
 *   nothing is written back and `status.writebackError` names it, since leaving it out would
 *   delete it in the backend. (An element that isn't a `Y.Map` at all only counts as the
 *   backend's if its key is its backend ID.)
 */

/** Top-level map of the metamodels, keyed by library metamodel ID. Values: {@link ModelFields}. */
export const MODELS = 'models';
/** Top-level map of the relations. Values: {@link RelationFields}. */
export const RELATIONS = 'relations';
/** Top-level map of the views. Values: {@link ViewFields}. */
export const VIEWS = 'views';
/** Top-level map of the canvas positions. See {@link LayoutFields}. */
export const LAYOUT = 'layout';
/** Top-level map the server reports in. See {@link StatusFields}. Never written back. */
export const STATUS = 'status';

/** Map in {@link LAYOUT} with the positions of the metamodels. See {@link LayoutFields}. */
export const LAYOUT_META_MODELS = 'metaModels' satisfies keyof LayoutFields;
/** Map in {@link LAYOUT} with the reaction layouts. See {@link LayoutFields}. */
export const LAYOUT_REACTIONS = 'reactions' satisfies keyof LayoutFields;
/** Field of {@link STATUS} with the reason of the last failed writeback. See {@link StatusFields}. */
export const WRITEBACK_ERROR = 'writebackError' satisfies keyof StatusFields;
/** Field of {@link STATUS} that identifies the room the document belongs to. See {@link StatusFields}. */
export const EPOCH = 'epoch' satisfies keyof StatusFields;
/** Field of {@link STATUS} that tells whether a publish is running. See {@link StatusFields}. */
export const PUBLISH = 'publish' satisfies keyof StatusFields;
/** Field of {@link STATUS} that changes when the constraint rule sets change. See {@link StatusFields}. */
export const RULE_SETS_REVISION = 'ruleSetsRevision' satisfies keyof StatusFields;

/** URL parameter in which a client sends the {@link EPOCH} of its document when it connects. */
export const EPOCH_PARAM = 'epoch';
/**
 * WebSocket close code with which the server closes the connection of a client whose document
 * belongs to an earlier room of the project that is no longer kept (see {@link StatusFields.epoch}).
 * Changes made in that document and not sent yet are lost.
 */
export const OUTDATED_DOCUMENT_CLOSE_CODE = 4409;
/**
 * WebSocket close code with which the server closes the connections of a project that was moved to
 * the trash or deleted. Changes that weren't written back are lost. A connection to a project the
 * backend doesn't have is refused with it too (close reason `Project removed`), until the project
 * is restored from the trash, so clients shouldn't reconnect on their own.
 */
export const PROJECT_REMOVED_CLOSE_CODE = 4410;
/**
 * WebSocket close code with which the server closes the connections of a user who is no longer a
 * member of the project (removed, or account deleted; close reason `Access revoked`). Changes not
 * sent yet are lost. A connection of a user without access is refused with it too (close reason
 * `No access`), so clients must not reconnect on their own.
 */
export const ACCESS_REVOKED_CLOSE_CODE = 4403;
/**
 * WebSocket close code with which the server refuses a connection whose URL is invalid, e.g. its
 * room name. Connecting again can't help. Close reason: `Bad request`.
 *
 * The server refuses a connection by accepting it and closing it right away, without joining the
 * room: browsers can read close codes, but not the status of a rejected handshake.
 */
export const BAD_REQUEST_CLOSE_CODE = 4400;
/**
 * WebSocket close code with which the server refuses a connection without an access token, or with
 * one the backend doesn't accept (e.g. an expired one). Clients renew the token and connect again;
 * if it is still refused, the user has to sign in again. Close reason: `Unauthorized`.
 */
export const UNAUTHORIZED_CLOSE_CODE = 4401;
/**
 * WebSocket close code with which the server refuses a connection after an unexpected error.
 * Close reason: `Server error`.
 *
 * Like the other codes from `4500` to `4599`, it lets y-websocket 3 clients reconnect, with a
 * growing delay.
 */
export const SERVER_ERROR_CLOSE_CODE = 4500;
/**
 * WebSocket close code with which the server refuses a connection because the backend failed or
 * didn't answer in time, or the project could not be loaded. Connecting again later may work.
 * Close reason: `Unavailable`.
 */
export const UNAVAILABLE_CLOSE_CODE = 4503;
/**
 * WebSocket close code with which the server closes the connections of a user who may now only
 * view the project. Clients ask the backend for the role again and connect with a new, empty
 * document (no epoch), because the role is applied at connect. Close reason: `Role changed`.
 *
 * Like the other codes from `4400` to `4499`, it makes y-websocket 3 clients stop reconnecting.
 */
export const ROLE_CHANGED_CLOSE_CODE = 4412;

/** Fields every element has. */
export interface SoftDeletable {
  /** Deleted, but kept so that a concurrent edit isn't lost and the deletion can be undone. */
  softDeleted: boolean;
  /**
   * Key of the metamodel whose deletion also deleted this element, so that restoring the
   * metamodel restores exactly these. `null` if the element was deleted itself.
   */
  softDeletedVia: string | null;
}

/** Fields of a metamodel (a `Y.Map` in {@link MODELS}). */
export interface ModelFields extends SoftDeletable, CopyFields {
  /** Name of the metamodel in this project. */
  name: string;
  /**
   * Set by a client on a soft-deleted metamodel to delete it for good. The server deletes it in the
   * backend and then removes it from the document. Absent otherwise.
   */
  permanentlyDeleted?: boolean;
}

/**
 * IDs of the project's own copy of a metamodel, which the backend makes when the metamodel is
 * written back. Every member of the project may read the copy's files, unlike those of the library
 * metamodel, which only its owner may read. Set by the server when it loads the project and after
 * each writeback, always as the backend has them: `null` until a new metamodel is written back. A
 * removed metamodel keeps them, since the backend keeps its copy. A client adds a metamodel without
 * them.
 */
export interface CopyFields {
  /** ID of the copy (`id` in `/details`). */
  projectMetaModelId: number | null;
  /** ID of the copy's ecore file. */
  ecoreFileId: number | null;
  /** ID of the copy's genmodel file, `null` if it has none. */
  genModelFileId: number | null;
}

/** Fields of a relation between two metamodels (a `Y.Map` in {@link RELATIONS}). */
export interface RelationFields extends SoftDeletable {
  /** ID of the relation in the backend; `null` until the server wrote a new relation back. */
  backendId: number | null;
  /** Library ID of the source metamodel. */
  sourceId: number;
  /** Library ID of the target metamodel. */
  targetId: number;
  /** ID of the relation's reaction file, if it has one. */
  reactionFileId: number | null;
  /**
   * Element-level mappings, as plain JSON objects with the fields of the backend's
   * `FineGranularMetaModelRelationRequest`. A new mapping is written back once it has a
   * `reactionFileStorageId` or a `lowCodeReactionRequestBase`. After a writeback, the server adds
   * the backend's `id` and generated `reactionFileStorageId` to new mappings, and sets
   * `regenerate` back to `false` once the backend regenerated a file.
   *
   * The array is replaced as a whole, also when the server adds IDs: if a client changes it at the
   * same moment, one of the two changes is lost. Lost IDs are brought back before the next
   * writeback.
   */
  fineGranular: Record<string, unknown>[];
}

/** Fields of a view (a `Y.Map` in {@link VIEWS}). */
export interface ViewFields extends SoftDeletable {
  /** ID of the view in the backend; `null` until the server wrote a new view back. */
  backendId: number | null;
  /** Name of the view, unique within the project. */
  name: string;
  /** Description of the view, edited character by character. */
  description: YText;
  /** ID of the NeoJoin file that defines the view. */
  fileStorageId: number;
  /** Library IDs of the metamodels the view uses. */
  metaModelIds: number[];
}

/** A position on the canvas. */
export interface Position {
  x: number;
  y: number;
}

/**
 * Parts of {@link LAYOUT}. The server creates both maps when it loads a project, so clients never
 * create them concurrently. The backend stores the layout without interpreting it; other keys of a
 * stored layout are kept as plain values.
 */
export interface LayoutFields {
  /** Position of each metamodel on the canvas, keyed by library metamodel ID. */
  metaModels: YMap<Position>;
  /** Reaction layout of each metamodel (its box and class positions), keyed by library ID. */
  reactions: YMap<unknown>;
}

/** Fields of {@link STATUS}, set by the server only. */
export interface StatusFields {
  /** Why the last writeback failed; `null` after a successful one. */
  writebackError: string | null;
  /**
   * Random ID of the room's document. A room opened again from the kept document of its dropped
   * room keeps it; the server creates a new one only when it loads the project into a new document
   * (no document kept anymore, e.g. after a restart). Clients send it as the `epoch` parameter when
   * they reconnect with a document that isn't empty, so the changes they made offline are merged.
   * If it is neither the current room's nor that of a kept document, the server closes the
   * connection with code `4409` without taking anything from the document; the client then starts
   * again with a new, empty document. Otherwise the outdated document would bring back what was
   * deleted since, because it can't be merged into a new document.
   */
  epoch: string;
  /**
   * Whether someone is publishing a new version of the project, and the latest published version,
   * as the backend reported it last. The server loads it when the room opens and whenever the
   * backend announces that a publish started or ended. Missing until it was loaded the first time;
   * a room opened again from a kept document shows the status kept with it until then, except a
   * running publish, which may be over meanwhile.
   */
  publish: PublishStatus;
  /**
   * Counts the changes of the project's constraint rule sets that the backend announced while the
   * room was open. The rule sets aren't in the document: when the value changes, clients load them
   * again (`GET /api/v1/vsums/{id}/rule-sets`). Missing until the first change; a room opened again
   * from a kept document keeps its value. Clients compare it for equality only: a new document
   * (e.g. after a restart) starts again at 1. A client also loads them again after reconnecting, as
   * it may have missed changes meanwhile.
   */
  ruleSetsRevision: number;
}

/** Whether a publish of a project is running, as the backend reports it. */
export interface PublishStatus {
  running: boolean;
  /** First and last name of the user who started the running publish; `null` if none runs. */
  startedBy: string | null;
  /** Number of the latest published version; `null` if the project has none yet. */
  latestVersion: number | null;
}
