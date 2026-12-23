import { isDeepStrictEqual } from 'node:util';
import { docs, getYDoc, type WSSharedDoc } from 'y-websocket/bin/utils';
import { BackendError, type BackendClient, type ProjectDetails } from './backend.js';
import { EPOCH, LAYOUT, MODELS, PUBLISH, STATUS, STORED_UML_LAYOUT } from './document.js';
import { writeEcore } from './ecore/writeEcore.js';
import { describeError } from './errors.js';
import {
  contentKeys,
  hasContents,
  liveModelKeys,
  positionsByName,
  projectModelKeys,
  readContents,
  removeContents,
  savableModelKeys,
  setContents,
  storedPositions,
  umlLayoutToStore,
} from './metaModelContents.js';
import {
  applyBackendState,
  applyProject,
  bumpRuleSetsRevision,
  DocumentError,
  fillDocument,
  onAddedMetaModel,
  SERVER_ORIGIN,
  setPublishStatus,
  setWritebackError,
  toSyncChanges,
  type SentState,
} from './projectSync.js';
import type { EcoreModel } from './ecore/model.js';
import { ServiceTokenError } from './serviceToken.js';
import { Y } from './yjs.js';
import {
  createWriteback,
  DEFAULT_WRITEBACK_TIMINGS,
  type Writeback,
  type WritebackTimings,
} from './writeback.js';

export interface RoomsOptions {
  /** Loads projects and writes their changes back. */
  backend: BackendClient;
  /** Defaults to {@link DEFAULT_WRITEBACK_TIMINGS}. */
  writeback?: Partial<WritebackTimings>;
  /** Defaults to {@link DEFAULT_DORMANT_ROOMS}. */
  dormantRooms?: Partial<DormantRoomOptions>;
}

/**
 * How the documents of dropped rooms are kept, so that a client that was offline meanwhile can
 * still send its changes; see {@link createRooms}.
 */
export interface DormantRoomOptions {
  /** How long the document of a dropped room is kept. `0` keeps none. */
  ttlMs: number;
  /** How many documents of dropped rooms are kept at most; the oldest is forgotten first. */
  maxRooms: number;
  /**
   * How long one document (one epoch) is used at most, from when the project was loaded into it.
   * Its Yjs history (every overwritten value, every client) only grows, so a room dropped after that
   * is not kept, and the next join loads the project into a new, compact document.
   */
  maxAgeMs: number;
  /** The current time in milliseconds, which the other options are measured with. */
  now: () => number;
}

/** A day, at most 500 projects (a project's document is small), and a week per document. */
export const DEFAULT_DORMANT_ROOMS: DormantRoomOptions = {
  ttlMs: 24 * 60 * 60 * 1000,
  maxRooms: 500,
  maxAgeMs: 7 * 24 * 60 * 60 * 1000,
  now: Date.now,
};

/** A room a connection uses: the shared document of one project. */
export interface JoinedRoom {
  readonly doc: WSSharedDoc;
  /**
   * Whether the room was dropped since it was joined, e.g. because its project was removed (see
   * {@link Rooms.remove}); a later join gets a new room. A connection must not be set up for a
   * dropped room: y-websocket would give it the document it has under the room's name now, a new
   * one that no room loads or writes back, or the new room's.
   */
  readonly dropped: boolean;
  /** Ends this use of the room. Further calls do nothing. */
  release(): void;
}

export interface Rooms {
  /**
   * Joins the room of a project. The first join loads the project into a new document, or into the
   * kept document of the project's dropped room (see {@link createRooms}); later ones wait for that.
   * Every join must be released when its connection ends.
   *
   * `epoch` is the epoch of the client's document, if it has one (see `StatusFields.epoch`). Then
   * the client may only join the current room with that epoch, or open the room again from a kept
   * document with that epoch: it never creates a room with a new epoch.
   *
   * @throws BackendError or ServiceTokenError if loading the project failed
   * @throws RoomsClosedError if the rooms are being closed
   * @throws OutdatedDocumentError if `epoch` is given but is neither the current room's nor that of
   *     the project's kept document
   * @throws ProjectRemovedError if the project was removed while it was loading
   */
  join(roomName: string, projectId: string, epoch?: string): Promise<JoinedRoom>;
  /**
   * Writes back the changes of all rooms, once, and drops the rooms. Gives up waiting after
   * `timeoutMs`. Later joins fail.
   */
  closeAll(timeoutMs: number): Promise<void>;
  /**
   * Brings changes the backend got outside the document into the room's document, e.g. a version
   * restore. Does nothing if the project has no room; the next user loads it fresh.
   *
   * The room's writeback is paused right away, before this returns, and stays paused until the
   * reload is done: a writeback, which always sends the complete state, would undo the backend's
   * change. A writeback that is already running is waited for. Then the project is loaded (retried
   * with a growing delay if that fails) and only the differences are applied to the document, so
   * the connected clients keep their connection and receive them like any other change. The backend
   * wins: changes made in the document that weren't written back yet are dropped.
   *
   * A room nobody uses anymore (kept because its changes weren't written back) is dropped instead.
   * Calls during a reload make it load the project once more afterwards. Resolves when the reload is
   * done; never rejects.
   */
  reload(roomName: string): Promise<void>;
  /**
   * Writes the room's changes back now instead of after the delay, e.g. before the backend
   * publishes the project, and resolves when that finished. Waits for a running reload first: the
   * backend wins then anyway. Also writes changes the backend rejected before, as it may accept
   * them now. Nothing is written if the project has no room or it is still loading, since then the
   * backend has everything.
   *
   * Resolves with why writing back failed, e.g. the backend's message, if it did, and with
   * `undefined` otherwise. Users see the same reason in `status.writebackError`, after a sentence
   * saying that the changes could not be saved. Never rejects.
   */
  flush(roomName: string): Promise<string | undefined>;
  /**
   * Drops the room of a project that was moved to the trash or deleted, without writing it back:
   * the backend has no project to write it to anymore, so changes that weren't written back are
   * lost. A running reload stops, and users whose join is still loading the project are rejected
   * with {@link ProjectRemovedError}.
   *
   * The backend is asked for the project first, and the room is dropped only if it answers `404`.
   * So a notification that arrives late or twice, e.g. after the project was restored from the
   * trash and opened again, leaves the room alone. Does nothing, without asking the backend, if the
   * project has no room. The kept document of a room dropped before the project was removed stays
   * (see {@link createRooms}): everything in it was written back, so a restored project opens from
   * it again, and clients that were offline still merge their changes.
   *
   * The connections still using a dropped room must be closed by the caller; their joins must still
   * be released. Joins whose connection isn't set up yet see it in {@link JoinedRoom.dropped}. The
   * next join opens a new room, e.g. after the project was restored.
   *
   * Resolves with whether a room was dropped.
   *
   * @throws BackendError or ServiceTokenError if the backend could not be asked; the room is kept
   */
  remove(roomName: string): Promise<boolean>;
  /**
   * Loads the project's publish status from the backend into the room's document
   * (`status.publish`), e.g. after the backend announced that a publish started or ended. Waits
   * for a room that is still loading. Does nothing, without asking the backend, if the project has
   * no room or its room could not be loaded: a room loads the status when it opens.
   *
   * @throws BackendError or ServiceTokenError if the status could not be loaded
   */
  refreshPublishStatus(roomName: string): Promise<void>;
  /**
   * Counts one more change of the project's constraint rule sets in the room's document
   * (`status.ruleSetsRevision`), after the backend announced one, so that clients load them again.
   * Loads nothing from the backend. Waits for a room that is still loading, as its clients may have
   * loaded the rule sets before the change. Does nothing if the project has no room or its room
   * could not be loaded: clients load the rule sets when they open the project. Never rejects.
   */
  markRuleSetsChanged(roomName: string): Promise<void>;
}

/**
 * Thrown by {@link Rooms.join} for a document of a room that no longer exists: its epoch is neither
 * the current room's nor that of a kept document of a dropped room (see {@link createRooms}).
 */
export class OutdatedDocumentError extends Error {
  constructor() {
    super('The document belongs to an earlier room of the project');
    this.name = 'OutdatedDocumentError';
  }
}

/** Thrown by {@link Rooms.join} once the rooms are being closed. */
export class RoomsClosedError extends Error {
  constructor() {
    super('The server is shutting down');
    this.name = 'RoomsClosedError';
  }
}

/** Thrown by {@link Rooms.join} if the project was removed while it was loading. */
export class ProjectRemovedError extends Error {
  constructor() {
    super('The project was removed');
    this.name = 'ProjectRemovedError';
  }
}

/** The document of a room that was dropped after its last user left; see {@link createRooms}. */
interface DormantRoom {
  readonly epoch: string;
  /** When the project was loaded into the document, by {@link DormantRoomOptions.now}. */
  readonly epochCreatedAt: number;
  /** The document's complete state, as a Yjs update. */
  readonly state: Uint8Array;
  /**
   * The project as the backend returned it last, which the document matches; `undefined` if the
   * backend's state may not be in the document (a reload was cut short).
   */
  readonly known: ProjectDetails | undefined;
  /** When the room was dropped, by {@link DormantRoomOptions.now}. */
  readonly droppedAt: number;
  /** The ecore each metamodel's contents were loaded from, see `Room.ecores`. */
  readonly ecores: ReadonlyMap<string, string>;
  /** See `Room.savedEcores`. */
  readonly savedEcores: ReadonlyMap<string, string>;
}

interface Room {
  readonly name: string;
  readonly projectId: string;
  readonly doc: WSSharedDoc;
  /** Random ID of this room, in the document's `status` (see `StatusFields.epoch`). */
  readonly epoch: string;
  /** When the project was loaded into a new document with this epoch. */
  readonly epochCreatedAt: number;
  /** Resolves when the project was loaded into the document. */
  loaded: Promise<void>;
  isLoaded: boolean;
  /** Number of joins that are not released yet. */
  users: number;
  dropped: boolean;
  /** Whether the room was dropped because its project was removed, see {@link Rooms.remove}. */
  removed: boolean;
  writeback?: Writeback;
  /** The project as the backend returned it last. */
  known?: ProjectDetails;
  /**
   * What the last sync request contained, as long as the backend's state after it isn't brought
   * into the document yet.
   */
  unconfirmed?: SentState;
  /** The running reload, see {@link Rooms.reload}. */
  reloading?: Promise<void>;
  /** Whether the project must be loaded (again) by the running reload. */
  reloadRequested: boolean;
  /** Ends the wait before the reload's next attempt, e.g. when the room is dropped. */
  wakeReload?: () => void;
  /** Whether a reload stopped before it brought the backend's state into the document. */
  reloadCutShort?: boolean;
  /** Why the changes could not be written back, until they are, or a reload discards them. */
  writebackFailure?: string;
  /** Number of loads of the publish status started, see {@link loadPublishStatus}. */
  publishLoads: number;
  /** Number of the load whose publish status the document shows. */
  publishShown: number;
  /** Ends the wait before the next attempt to load the publish status, e.g. when the room is dropped. */
  wakePublishStatus?: () => void;
  /**
   * The ecore each metamodel's contents were loaded from, by library ID, to tell on reload whether
   * the backend changed it.
   */
  ecores: Map<string, string>;
  /**
   * The ecore of each metamodel's contents as the server wrote it when they were loaded or last
   * saved, by library ID. A metamodel is saved only if its contents give another ecore now, so one
   * nobody changed isn't sent (the ecore the server writes needn't be the loaded one byte for byte).
   */
  savedEcores: Map<string, string>;
  /**
   * Increased whenever all contents were brought up to date with the backend (on reload), so that
   * contents loaded before are dropped instead of applied over newer ones.
   */
  contentsGeneration: number;
  /** The running load of contents, see {@link requestContents}. */
  contentsLoading?: Promise<void>;
  /** Whether the running load of contents must look once more for contents to load. */
  contentsRequested: boolean;
  /** Metamodels whose ecore may have changed in the backend but could not be loaded yet. */
  contentsToCheck: Set<string>;
  /**
   * Metamodels whose ecore the backend refused to give (e.g. `404`), so asking again would not
   * help. They are asked for again after a reload, or after they were deleted and restored.
   */
  contentsRefused: Set<string>;
  /** Ends the wait before the next attempt to load contents, e.g. when the room is dropped. */
  wakeContents?: () => void;
}

/**
 * Creates the rooms of a collaboration server. Each room holds the shared document of one project,
 * loaded from the backend when the first user joins.
 *
 * - Nobody gets the document before it is loaded. If loading fails, the document is dropped
 *   without ever being written back, since an empty document would delete the project.
 * - Changes from clients start a writeback of the room's {@link Writeback}; the server's own
 *   changes (origin {@link SERVER_ORIGIN}) don't. A change that adds or restores a metamodel is
 *   written back right away, so the backend makes the project's copy, whose IDs other users need.
 * - When the last user leaves, the changes are written back. The room is dropped only once
 *   everything is written back, so a user who comes back meanwhile gets the same document. A room
 *   whose changes the backend rejected (and rejects again when the last user leaves) stays in
 *   memory until a user fixes them or the server stops.
 * - The document of a dropped room is kept for a while (see {@link DormantRoomOptions}). The next
 *   join opens the room from it, with the same epoch. So a client that was offline when the room
 *   was dropped can still join with its document and send the changes it made meanwhile: they are
 *   merged like those of any client that was offline briefly. If the backend changed the project
 *   meanwhile, that is applied first, like a reload: the backend wins, so elements it doesn't have
 *   (drafts never written back, deleted elements) are removed, and changes made offline to them
 *   are lost. Only when no document is kept anymore (expired, forgotten for newer ones, too old, or
 *   the server restarted) is the project loaded into a new room with a new epoch, and such a client
 *   is rejected as outdated.
 *
 * The documents are y-websocket's: each room's document is in its `docs` map under the room name,
 * where `setupWSConnection` finds it. Only one server per process may use them.
 */
export function createRooms({ backend, writeback: timings, dormantRooms }: RoomsOptions): Rooms {
  const definedTimings = Object.fromEntries(
    Object.entries(timings ?? {}).filter(([, value]) => value !== undefined),
  ) as Partial<WritebackTimings>;
  const dormancy: DormantRoomOptions = {
    ...DEFAULT_DORMANT_ROOMS,
    ...(Object.fromEntries(
      Object.entries(dormantRooms ?? {}).filter(([, value]) => value !== undefined),
    ) as Partial<DormantRoomOptions>),
  };
  const rooms = new Map<string, Room>();
  /** The kept documents of dropped rooms, by room name, the oldest first. */
  const dormant = new Map<string, DormantRoom>();
  let closing = false;

  /** Opens a room, from the kept document of its dropped room if there is one (see `join`). */
  function open(name: string, projectId: string, kept: DormantRoom | undefined): Room {
    if (docs.has(name)) {
      throw new Error(`y-websocket already has a document for room ${name}`);
    }
    const room: Room = {
      name,
      projectId,
      doc: getYDoc(name),
      epoch: kept?.epoch ?? crypto.randomUUID(),
      epochCreatedAt: kept?.epochCreatedAt ?? dormancy.now(),
      loaded: Promise.resolve(),
      isLoaded: false,
      users: 0,
      dropped: false,
      removed: false,
      reloadRequested: false,
      publishLoads: 0,
      publishShown: 0,
      ecores: new Map(kept?.ecores ?? []),
      savedEcores: new Map(kept?.savedEcores ?? []),
      contentsGeneration: 0,
      contentsRequested: false,
      contentsToCheck: new Set(),
      contentsRefused: new Set(),
    };
    room.loaded = backend
      .getProject(projectId)
      .then(async (project) =>
        loaded(room, project, kept, await loadEcores(projectId, projectModelKeys(project))),
      )
      .catch((error: unknown) => {
        if (kept !== undefined && error instanceof BackendError && error.status === 404) {
          forgetDormant(name, kept); // the project is gone; if it is restored, it starts anew
        }
        // Also if filling the document failed: the next user tries loading again.
        drop(room);
        throw error;
      });
    return room;
  }

  /**
   * Fills the document with the loaded project and its metamodels' contents, or with the kept
   * document of the dropped room and the changes the backend got since, and starts writing its
   * changes back.
   */
  function loaded(
    room: Room,
    project: ProjectDetails,
    kept: DormantRoom | undefined,
    ecores: Map<string, string | Error>,
  ): void {
    if (room.dropped) {
      throw room.removed ? new ProjectRemovedError() : new RoomsClosedError();
    }
    let skipped: string[] = [];
    if (kept === undefined) {
      room.doc.transact(() => {
        skipped = fillDocument(room.doc, project);
        applyContents(room, project.layout, ecores);
      }, SERVER_ORIGIN);
    } else {
      // The same document as before, so clients with the epoch can merge theirs into it.
      Y.applyUpdate(room.doc, kept.state, SERVER_ORIGIN);
      room.doc.transact(() => {
        // Only if the backend changed the project meanwhile, like a reload, since the backend wins:
        // otherwise the room is the one that was dropped, and what a live room keeps but the
        // backend doesn't have (drafts never written back, deleted elements) stays, so changes made
        // offline to it are kept too. The same for the contents of each metamodel.
        if (kept.known === undefined || !isSameBackendState(kept.known, project)) {
          skipped = applyProject(room.doc, project);
        }
        applyContents(room, project.layout, ecores);
      }, SERVER_ORIGIN);
      forgetDormant(room.name, kept);
    }
    // Not set again in a kept document: every change adds to its history.
    if (room.doc.getMap(STATUS).get(EPOCH) !== room.epoch) {
      room.doc.transact(() => room.doc.getMap(STATUS).set(EPOCH, room.epoch), SERVER_ORIGIN);
    }
    if (skipped.length > 0) {
      console.error(
        `Left out layout entries of ${room.name} that can't be stored: ${skipped.join(', ')}`,
      );
    }
    room.known = project;
    room.writeback = createWriteback({
      ...timings,
      write: () => write(room),
      isRetryable,
      onSuccess: () => {
        room.writebackFailure = undefined;
        setWritebackError(room.doc, null);
      },
      onFailure: (error, retryInMs) => reportFailure(room, error, retryInMs),
      onSettled: () => dropIfDone(room),
    });
    // Yjs calls observers before it emits the change's update, so the flag belongs to that update.
    let addsMetaModel = false;
    onAddedMetaModel(room.doc, () => (addsMetaModel = true));
    room.doc.on('update', (_update: Uint8Array, origin: unknown) => {
      const now = addsMetaModel;
      addsMetaModel = false;
      if (origin !== SERVER_ORIGIN) {
        // Other users can show a new metamodel only once the backend made the project's copy.
        room.writeback?.markChanged({ now });
      }
    });
    room.isLoaded = true;
    // Users who open the project while a publish runs see it. Not awaited: the project can be
    // edited without it.
    void loadPublishStatusOnOpen(room);
    requestContents(room);
    dropIfDone(room);
  }

  /**
   * Loads the ecore of each of these metamodels of a project, all at once. A failed load gives its
   * error instead.
   */
  async function loadEcores(projectId: string, keys: string[]): Promise<Map<string, string | Error>> {
    const results = await Promise.allSettled(
      keys.map((key) => backend.getMetaModelEcore(projectId, key)),
    );
    return new Map(
      keys.map((key, index): [string, string | Error] => {
        const result = results[index] as PromiseSettledResult<string>;
        if (result.status === 'fulfilled') {
          return [key, result.value];
        }
        return [key, result.reason instanceof Error ? result.reason : new Error(String(result.reason))];
      }),
    );
  }

  /**
   * Brings loaded ecores into the document, within the caller's transaction. A metamodel that isn't
   * deleted and has its project copy gets contents if it has none, and new ones if its ecore isn't
   * the one they were loaded from (the backend wins). Its classes keep their positions by name,
   * else get those stored in the project's `layout`. Contents of metamodels the document no longer
   * has are removed.
   */
  function applyContents(room: Room, layout: unknown, ecores: Map<string, string | Error>): void {
    removeOrphanedContents(room);
    const live = new Set(liveModelKeys(room.doc));
    for (const [key, ecore] of ecores) {
      if (ecore instanceof Error) {
        const retrying = isRetryable(ecore) ? ', trying again later' : '';
        console.error(
          `Loading the ecore of metamodel ${key} of ${room.name} failed${retrying}: ${describeError(ecore)}`,
        );
        (isRetryable(ecore) ? room.contentsToCheck : room.contentsRefused).add(key);
        continue;
      }
      room.contentsToCheck.delete(key);
      const loaded = hasContents(room.doc, key);
      if (!live.has(key) || (loaded && room.ecores.get(key) === ecore)) {
        continue;
      }
      const positions = loaded
        ? new Map([...storedPositions(layout, key), ...positionsByName(room.doc, key)])
        : storedPositions(layout, key);
      setContents(room.doc, key, ecore, positions);
      room.ecores.set(key, ecore);
      room.savedEcores.set(key, writeEcore(readContents(room.doc, key) as EcoreModel));
    }
  }

  /** Removes the contents of metamodels the document no longer has, e.g. deleted for good. */
  function removeOrphanedContents(room: Room): void {
    const models = room.doc.getMap(MODELS);
    for (const key of contentKeys(room.doc)) {
      if (!models.has(key)) {
        removeContents(room.doc, key);
        room.ecores.delete(key);
        room.savedEcores.delete(key);
        room.contentsToCheck.delete(key);
      }
    }
  }

  /**
   * Loads the contents the document lacks, e.g. of a metamodel that was added or restored and now
   * has its project copy, and those whose ecore could not be checked after a reload. Starts a load
   * unless one is running; then that one looks once more when it is done. While the backend fails,
   * it is tried again with a growing delay, as long as the room exists.
   */
  function requestContents(room: Room): void {
    if (room.dropped || !room.isLoaded) {
      return;
    }
    room.contentsRequested = true;
    room.contentsLoading ??= runContentsLoad(room)
      .catch((error: unknown) => {
        // Unexpected, so not tried again before the next writeback or reload asks for it.
        room.contentsRequested = false;
        console.error(`Loading the contents of ${room.name} failed: ${describeError(error)}`);
      })
      .finally(() => {
        room.contentsLoading = undefined;
        // Asked for after the load looked for the last time, but before it ended.
        if (room.contentsRequested) {
          requestContents(room);
        }
      });
  }

  async function runContentsLoad(room: Room): Promise<void> {
    for (let failures = 0; room.contentsRequested && !room.dropped; ) {
      room.contentsRequested = false;
      const keys = contentsToLoad(room);
      if (keys.length === 0) {
        continue;
      }
      const generation = room.contentsGeneration;
      const ecores = await loadEcores(room.projectId, keys);
      if (room.dropped) {
        return;
      }
      if (generation !== room.contentsGeneration) {
        // A reload brought newer contents meanwhile; look again what is still missing.
        room.contentsRequested = true;
        continue;
      }
      room.doc.transact(() => applyContents(room, room.known?.layout, ecores), SERVER_ORIGIN);
      // Contents a check kept may have been edited while it ran, and weren't saved meanwhile.
      markUnsavedContents(room);
      if (![...ecores.values()].some((ecore) => ecore instanceof Error && isRetryable(ecore))) {
        failures = 0;
        continue;
      }
      const { minRetryDelayMs, maxRetryDelayMs } = { ...DEFAULT_WRITEBACK_TIMINGS, ...definedTimings };
      await waitForContentsRetry(room, Math.min(minRetryDelayMs * 2 ** failures, maxRetryDelayMs));
      failures += 1;
      room.contentsRequested = true;
    }
  }

  /**
   * The metamodels whose contents must be loaded: those that aren't deleted, have their project
   * copy and have no contents yet or must be checked, except those the backend refused.
   */
  function contentsToLoad(room: Room): string[] {
    const live = liveModelKeys(room.doc);
    // A metamodel deleted and restored meanwhile is asked for again.
    for (const key of room.contentsRefused) {
      if (!live.includes(key)) {
        room.contentsRefused.delete(key);
      }
    }
    return live.filter(
      (key) =>
        !room.contentsRefused.has(key) &&
        (!hasContents(room.doc, key) || room.contentsToCheck.has(key)),
    );
  }

  /** Waits before the next attempt to load contents; dropping the room ends the wait early. */
  function waitForContentsRetry(room: Room, delay: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        room.wakeContents = undefined;
        resolve();
      };
      const timer = setTimeout(done, delay);
      room.wakeContents = done;
    });
  }

  /**
   * Loads the publish status when a room opens. While the backend fails, it is tried again with a
   * growing delay, as long as the room exists and no later load (after a notification) showed one:
   * otherwise users would see no status, or that of the kept document, until the next publish.
   */
  async function loadPublishStatusOnOpen(room: Room, failures = 0): Promise<void> {
    if (room.dropped || room.publishShown !== 0) {
      return;
    }
    try {
      await loadPublishStatus(room);
    } catch (error) {
      if (room.dropped) {
        return;
      }
      if (!isRetryable(error)) {
        console.error(`Loading the publish status of ${room.name} failed: ${describeError(error)}`);
        return;
      }
      const { minRetryDelayMs, maxRetryDelayMs } = { ...DEFAULT_WRITEBACK_TIMINGS, ...definedTimings };
      const delay = Math.min(minRetryDelayMs * 2 ** failures, maxRetryDelayMs);
      console.error(
        `Loading the publish status of ${room.name} failed, trying again in ${delay} ms: ${describeError(error)}`,
      );
      await waitForPublishStatusRetry(room, delay);
      await loadPublishStatusOnOpen(room, failures + 1);
    }
  }

  /** Waits before the next load; a publish-status notification ends the wait early. */
  function waitForPublishStatusRetry(room: Room, delay: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        room.wakePublishStatus = undefined;
        resolve();
      }, delay);
      room.wakePublishStatus = () => {
        clearTimeout(timer);
        room.wakePublishStatus = undefined;
        resolve();
      };
    });
  }

  /**
   * Loads the project's publish status into the room's document. Of loads that overlap, the answer
   * to the one started last wins: an earlier one may be answered later, with an older status.
   */
  async function loadPublishStatus(room: Room): Promise<void> {
    const load = ++room.publishLoads;
    const status = await backend.getPublishStatus(room.projectId);
    if (!room.dropped && load > room.publishShown) {
      room.publishShown = load;
      setPublishStatus(room.doc, status);
    }
  }

  /**
   * Writes the current state back, then brings the backend's IDs into the document, then saves the
   * metamodels whose contents changed. Sync request first, so that a new metamodel has its
   * project copy before its ecore is saved.
   */
  async function write(room: Room): Promise<void> {
    if (room.unconfirmed !== undefined) {
      // The last request may have reached the backend even though it failed, so its new elements
      // must get their IDs first. Sending them again without would create them again.
      refresh(room, room.unconfirmed, await backend.getProject(room.projectId), false);
    }
    const { changes, sent } = toSyncChanges(room.doc, room.known as ProjectDetails);
    room.unconfirmed = sent;
    await backend.syncChanges(room.projectId, changes);
    try {
      refresh(room, sent, await backend.getProject(room.projectId), true);
    } catch (error) {
      console.error(
        `Loading ${room.name} after writing it back failed; it is loaded again before the next writeback: ${describeError(error)}`,
      );
    }
    await saveContents(room);
  }

  /**
   * Saves the ecore of each metamodel that isn't deleted, is editable and whose contents changed
   * since they were loaded or last saved, one after another. One that fails doesn't stop the others;
   * the first failure is thrown afterwards, so the writeback reports it and tries again.
   */
  async function saveContents(room: Room): Promise<void> {
    let failure: unknown;
    for (const key of savableModelKeys(room.doc)) {
      // The backend may have changed the ecore meanwhile, and it wins: saved after the reload or
      // the check instead, if the contents stay (see markUnsavedContents).
      if (room.reloading !== undefined || room.contentsToCheck.has(key)) {
        continue;
      }
      const ecore = writeEcore(readContents(room.doc, key) as EcoreModel);
      if (ecore === room.savedEcores.get(key)) {
        continue;
      }
      try {
        await backend.saveMetaModelEcore(room.projectId, key, ecore);
      } catch (error) {
        failure ??= error;
        continue;
      }
      room.savedEcores.set(key, ecore);
      // The backend has this ecore now, so a reload doesn't take it for a change of the backend.
      room.ecores.set(key, ecore);
    }
    if (failure !== undefined) {
      throw failure;
    }
  }

  /**
   * Starts a writeback if the document has metamodel contents or class positions that aren't
   * saved, e.g. edited right before a reload that kept them since the backend's ecore didn't
   * change: the reload counts all changes as written.
   */
  function markUnsavedContents(room: Room): void {
    const changedEcore = savableModelKeys(room.doc).some(
      (key) =>
        !room.contentsToCheck.has(key) &&
        writeEcore(readContents(room.doc, key) as EcoreModel) !== room.savedEcores.get(key),
    );
    // The layout in the document is the backend's after a reload or writeback.
    const stored: unknown = room.doc.getMap(LAYOUT).toJSON()[STORED_UML_LAYOUT];
    const models = room.doc.getMap(MODELS);
    const storedPositions = Object.fromEntries(
      Object.entries(isRecord(stored) ? stored : {}).filter(
        ([key, positions]) => models.has(key) && isRecord(positions) && Object.keys(positions).length > 0,
      ),
    );
    const changedPositions = !isDeepStrictEqual(umlLayoutToStore(room.doc, stored), storedPositions);
    if (changedEcore || changedPositions) {
      room.writeback?.markChanged();
    }
  }

  /**
   * Brings the backend's IDs into the document after a sync request, and with them the contents of
   * metamodels that now have their project copy. Contents of metamodels deleted for good go.
   */
  function refresh(room: Room, sent: SentState, project: ProjectDetails, applied: boolean): void {
    room.doc.transact(() => {
      applyBackendState(room.doc, sent, project, { applied });
      removeOrphanedContents(room);
    }, SERVER_ORIGIN);
    room.known = project;
    room.unconfirmed = undefined;
    requestContents(room);
  }

  function reportFailure(room: Room, error: unknown, retryInMs: number | undefined): void {
    const retrying = retryInMs === undefined ? '' : `, trying again in ${retryInMs} ms`;
    const detail = error instanceof BackendError && error.detail ? ` (${error.detail})` : '';
    console.error(`Writing back ${room.name} failed${retrying}: ${describeError(error)}${detail}`);
    room.writebackFailure = reasonForUsers(error);
    setWritebackError(
      room.doc,
      retryInMs === undefined
        ? `The changes could not be saved: ${room.writebackFailure}`
        : `The changes could not be saved yet and are tried again: ${room.writebackFailure}`,
    );
  }

  function leave(room: Room): void {
    if (room.users > 0 || !room.isLoaded) {
      return;
    }
    // Written back right away instead of after the delay, also if the last writeback was rejected:
    // the backend may accept it now. dropIfDone runs when that finished.
    void room.writeback?.flush({ force: true });
  }

  function dropIfDone(room: Room): void {
    const writeback = room.writeback;
    if (
      room.users === 0 &&
      room.isLoaded &&
      room.reloading === undefined &&
      writeback &&
      !writeback.busy &&
      !writeback.hasChanges
    ) {
      keepDormant(room);
      drop(room);
    }
  }

  /**
   * Keeps the document of a room that is dropped because everything is written back. Not if the
   * backend's IDs for the last writeback's new elements aren't in the document: the backend's state
   * applied when the room is opened again would replace those elements, and a client's changes to
   * them would be lost. Not either once the document is older than `maxAgeMs`.
   */
  function keepDormant(room: Room): void {
    if (
      closing ||
      room.unconfirmed !== undefined ||
      dormancy.ttlMs <= 0 ||
      dormancy.maxRooms <= 0 ||
      dormancy.now() - room.epochCreatedAt >= dormancy.maxAgeMs
    ) {
      return;
    }
    // A publish running now may be over when the room opens again. Then the room loads the status
    // anew, and until it has, nobody should see the publish as running.
    const status = room.doc.getMap(STATUS);
    if ((status.get(PUBLISH) as { running?: unknown } | undefined)?.running === true) {
      room.doc.transact(() => status.delete(PUBLISH), SERVER_ORIGIN);
    }
    dormant.delete(room.name); // so that it is the newest
    dormant.set(room.name, {
      epoch: room.epoch,
      epochCreatedAt: room.epochCreatedAt,
      state: Y.encodeStateAsUpdate(room.doc),
      known: room.reloadCutShort ? undefined : room.known,
      droppedAt: dormancy.now(),
      ecores: new Map(room.ecores),
      savedEcores: new Map(room.savedEcores),
    });
    for (const [name, kept] of dormant) {
      if (dormant.size <= dormancy.maxRooms && !isExpired(kept)) {
        break; // the rest is newer
      }
      dormant.delete(name);
    }
  }

  /** The kept document of a dropped room, unless it expired. */
  function dormantRoom(name: string): DormantRoom | undefined {
    const kept = dormant.get(name);
    if (kept !== undefined && isExpired(kept)) {
      dormant.delete(name);
      return undefined;
    }
    return kept;
  }

  function isExpired(kept: DormantRoom): boolean {
    return dormancy.now() - kept.droppedAt >= dormancy.ttlMs;
  }

  /** Forgets a kept document, unless a newer one was kept for the room meanwhile. */
  function forgetDormant(name: string, kept: DormantRoom): void {
    if (dormant.get(name) === kept) {
      dormant.delete(name);
    }
  }

  function drop(room: Room): void {
    if (room.dropped) {
      return;
    }
    room.dropped = true;
    room.wakeReload?.();
    room.wakePublishStatus?.();
    room.wakeContents?.();
    room.writeback?.dispose();
    if (rooms.get(room.name) === room) {
      rooms.delete(room.name);
    }
    if (docs.get(room.name) === room.doc) {
      docs.delete(room.name);
    }
    room.doc.destroy();
  }

  /** Asks the backend whether it still has the project. Only `404` counts as not having it. */
  async function projectExists(projectId: string): Promise<boolean> {
    try {
      await backend.getProject(projectId);
      return true;
    } catch (error) {
      if (error instanceof BackendError && error.status === 404) {
        return false;
      }
      throw error;
    }
  }

  /** Reloads the room's project as long as that is requested; see {@link Rooms.reload}. */
  async function runReload(room: Room): Promise<void> {
    try {
      await room.loaded;
    } catch {
      room.reloading = undefined;
      return; // the room was dropped without ever being written back
    }
    const writeback = room.writeback as Writeback;
    while (room.reloadRequested && !room.dropped) {
      room.reloadRequested = false;
      await writeback.pause();
      const project = await loadAgain(room);
      const ecores = project && (await loadEcores(room.projectId, projectModelKeys(project)));
      if (project === undefined || ecores === undefined || room.dropped) {
        room.reloadCutShort = true; // the document may lack the backend's change
        break; // the room was dropped or nobody uses it anymore
      }
      // Asked for again: the backend may have the metamodel now.
      room.contentsRefused.clear();
      let skipped: string[] = [];
      room.doc.transact(() => {
        skipped = applyProject(room.doc, project);
        applyContents(room, project.layout, ecores);
      }, SERVER_ORIGIN);
      room.contentsGeneration += 1;
      if (skipped.length > 0) {
        console.error(
          `Left out layout entries of ${room.name} that can't be stored: ${skipped.join(', ')}`,
        );
      }
      room.known = project;
      room.unconfirmed = undefined;
    }
    room.reloading = undefined;
    if (!room.dropped) {
      // The document has the backend's state now, or nobody uses it and it is dropped next.
      writeback.resume({ discardChanges: true });
      room.writebackFailure = undefined;
      markUnsavedContents(room);
      requestContents(room);
      dropIfDone(room);
    }
  }

  /**
   * Loads the room's project, retrying with a growing delay until that succeeds. Returns
   * `undefined` instead once the room is dropped or nobody uses it anymore: then the backend's
   * state is loaded fresh when the next user joins.
   */
  async function loadAgain(room: Room): Promise<ProjectDetails | undefined> {
    const { minRetryDelayMs, maxRetryDelayMs } = { ...DEFAULT_WRITEBACK_TIMINGS, ...definedTimings };
    for (let failures = 0; ; failures += 1) {
      if (room.dropped || room.users === 0) {
        return undefined;
      }
      try {
        const project = await backend.getProject(room.projectId);
        return room.dropped ? undefined : project;
      } catch (error) {
        if (room.dropped) {
          return undefined;
        }
        const delay = Math.min(minRetryDelayMs * 2 ** failures, maxRetryDelayMs);
        console.error(`Reloading ${room.name} failed, trying again in ${delay} ms: ${describeError(error)}`);
        setWritebackError(
          room.doc,
          'Changes made outside this document could not be loaded yet, so nothing is saved until ' +
            `they are: ${reasonForUsers(error)}`,
        );
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, delay);
          room.wakeReload = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        room.wakeReload = undefined;
      }
    }
  }

  return {
    reload(roomName) {
      const room = rooms.get(roomName);
      if (room === undefined || room.dropped) {
        return Promise.resolve();
      }
      // Right away, so that no writeback starts after the backend's notification.
      void room.writeback?.pause();
      room.reloadRequested = true;
      room.reloading ??= runReload(room);
      return room.reloading;
    },

    async flush(roomName) {
      const room = rooms.get(roomName);
      if (room === undefined) {
        return undefined;
      }
      await room.reloading;
      await room.writeback?.flush({ force: true });
      // Not hasChanges: a change made right after the write doesn't mean it failed.
      return room.writebackFailure;
    },

    async refreshPublishStatus(roomName) {
      const room = rooms.get(roomName);
      if (room === undefined) {
        return;
      }
      try {
        await room.loaded;
      } catch {
        return; // nothing to show it in; the next room loads it when it opens
      }
      if (!room.dropped) {
        await loadPublishStatus(room);
      }
    },

    async markRuleSetsChanged(roomName) {
      const room = rooms.get(roomName);
      if (room === undefined) {
        return;
      }
      try {
        await room.loaded;
      } catch {
        return; // nobody has the project open from this room
      }
      if (!room.dropped) {
        bumpRuleSetsRevision(room.doc);
      }
    },

    async remove(roomName) {
      const room = rooms.get(roomName);
      if (room === undefined || (await projectExists(room.projectId))) {
        return false;
      }
      // The room may have been dropped, or replaced by a new one, meanwhile.
      const current = rooms.get(roomName);
      if (current === undefined) {
        return false;
      }
      current.removed = true;
      // Disposes the writeback, so the users leaving afterwards start none.
      drop(current);
      return true;
    },

    async join(roomName, projectId, epoch) {
      if (closing) {
        throw new RoomsClosedError();
      }
      let room = rooms.get(roomName);
      // Looked up once: it could expire before a second lookup, and the epoch accepted here would
      // then join a new document.
      const kept = room === undefined ? dormantRoom(roomName) : undefined;
      if (epoch !== undefined && epoch !== (room?.epoch ?? kept?.epoch)) {
        throw new OutdatedDocumentError();
      }
      if (room === undefined) {
        room = open(roomName, projectId, kept);
        rooms.set(roomName, room);
      }
      const joined = room;
      joined.users += 1;
      let released = false;
      const release = () => {
        if (!released) {
          released = true;
          joined.users -= 1;
          leave(joined);
        }
      };
      try {
        await joined.loaded;
      } catch (error) {
        release();
        throw error;
      }
      return {
        doc: joined.doc,
        get dropped() {
          return joined.dropped;
        },
        release,
      };
    },

    async closeAll(timeoutMs) {
      closing = true;
      const all = [...rooms.values()];
      const writebacks = all.map(async (room) => {
        try {
          await room.loaded;
        } catch {
          return; // nothing was loaded, so there is nothing to write back
        }
        await room.writeback?.flush({ retry: false, force: true });
      });
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(writebacks),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
      for (const room of all) {
        if (room.writeback?.hasChanges) {
          const reason = room.doc.getMap('status').get('writebackError');
          console.error(
            `The latest changes of ${room.name} could not be saved before shutting down${typeof reason === 'string' ? `: ${reason}` : ''}`,
          );
        }
        drop(room);
      }
      dormant.clear();
    },
  };
}

/**
 * Whether two answers of the backend give the same document: applying `b` to a document filled from
 * `a` changes nothing. Ignores what the document doesn't hold (e.g. `updatedAt`) and the order of
 * fine-granular mappings.
 */
function isSameBackendState(a: ProjectDetails, b: ProjectDetails): boolean {
  const doc = new Y.Doc();
  try {
    fillDocument(doc, a);
    let changed = false;
    doc.on('update', () => (changed = true));
    applyProject(doc, b);
    return !changed;
  } finally {
    doc.destroy();
  }
}

/**
 * Whether a failed writeback is tried again later: the backend or Keycloak didn't answer, failed,
 * or asked to wait. Other answers (e.g. `400` for an invalid state) would come again.
 */
export function isRetryable(error: unknown): boolean {
  if (error instanceof ServiceTokenError) {
    return true;
  }
  if (error instanceof BackendError) {
    return error.status === undefined || error.status >= 500 || error.status === 429;
  }
  return false;
}

/** Why a writeback failed, for the users of the room. */
function reasonForUsers(error: unknown): string {
  if (error instanceof BackendError) {
    if (error.detail !== undefined) {
      return error.detail;
    }
    return error.status === undefined
      ? 'the backend is not available'
      : `the backend answered with status ${error.status}`;
  }
  if (error instanceof ServiceTokenError) {
    return 'the collaboration server could not log in to the backend';
  }
  if (error instanceof DocumentError) {
    return error.message;
  }
  return 'an unexpected error occurred';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
