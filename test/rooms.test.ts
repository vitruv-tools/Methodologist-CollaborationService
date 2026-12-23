import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { docs } from 'y-websocket/bin/utils';
import type { Doc, Map as YMap } from 'yjs';
import { BackendError } from '../src/backend.js';
import { SERVER_ORIGIN, setWritebackError } from '../src/projectSync.js';
import {
  createRooms,
  DEFAULT_DORMANT_ROOMS,
  isRetryable,
  OutdatedDocumentError,
  ProjectRemovedError,
  RoomsClosedError,
  type Rooms,
} from '../src/rooms.js';
import { ServiceTokenError } from '../src/serviceToken.js';
import { Y } from '../src/yjs.js';
import { FakeProjects, gate } from './fakeProjects.js';

const TIMINGS = { debounceMs: 20, maxWaitMs: 200, minRetryDelayMs: 10, maxRetryDelayMs: 40 };

let backend: FakeProjects;
let rooms: Rooms;
let logged: ReturnType<typeof vi.spyOn>;
/** The time the kept documents of dropped rooms are measured with. */
let now: number;

beforeEach(() => {
  backend = new FakeProjects();
  backend.add('1', { metaModels: [{ id: 101, sourceId: 1, name: 'Car' }, { id: 102, sourceId: 2, name: 'Brake' }] });
  now = 0;
  rooms = createRooms({ backend, writeback: TIMINGS, dormantRooms: { now: () => now } });
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  await rooms.closeAll(1000);
  logged.mockRestore();
});

/** Changes the document as a client would. */
function edit(doc: Doc, change: (doc: Doc) => void): void {
  doc.transact(() => change(doc), 'client');
}

function rename(doc: Doc, name: string, key = '1'): void {
  edit(doc, () => (doc.getMap('models').get(key) as YMap<unknown>).set('name', name));
}

/** Lets the kept documents of the rooms dropped so far expire. */
function expireDroppedRooms(): void {
  now += DEFAULT_DORMANT_ROOMS.ttlMs;
}

function addRelation(doc: Doc, reactionFileId: number): YMap<unknown> {
  const relation = new Y.Map<unknown>(
    Object.entries({
      backendId: null,
      sourceId: 1,
      targetId: 2,
      reactionFileId,
      fineGranular: [],
      softDeleted: false,
      softDeletedVia: null,
    }),
  );
  edit(doc, () => doc.getMap('relations').set('new-relation', relation));
  return relation;
}

function addView(doc: Doc, name: string): YMap<unknown> {
  const view = new Y.Map<unknown>(
    Object.entries({
      backendId: null,
      name,
      description: new Y.Text(),
      fileStorageId: 70,
      metaModelIds: [1],
      softDeleted: false,
      softDeletedVia: null,
    }),
  );
  edit(doc, () => doc.getMap('views').set('new-view', view));
  return view;
}

/** Lets the next sync request reach the backend, but fail as if it had timed out. */
function timeOutAfterApplyingNextSync(): void {
  const send = backend.syncChanges.bind(backend);
  let timeouts = 1;
  backend.syncChanges = async (projectId, changes) => {
    await send(projectId, changes);
    if (timeouts-- > 0) {
      throw new BackendError(undefined, 'The backend is not available: timeout');
    }
  };
}

/** The copy fields of a metamodel whose copy has no files, as the projects of these tests. */
const NO_FILES = (projectMetaModelId: number) => ({ projectMetaModelId, ecoreFileId: null, genModelFileId: null });

const storedName = () => backend.projects.get('1')?.metaModels[0].name;
const writebackError = (doc: Doc) => doc.getMap('status').get('writebackError');

describe('joining', () => {
  it('loads the project into the document of the room', async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    expect(doc.getMap('models').toJSON()).toEqual({
      '1': { name: 'Car', ...NO_FILES(101), softDeleted: false, softDeletedVia: null },
      '2': { name: 'Brake', ...NO_FILES(102), softDeleted: false, softDeletedVia: null },
    });
    expect(backend.loads).toEqual(['1']);
  });

  it("puts the document into y-websocket's docs, built with the server's Yjs", async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    expect(docs.get('vsum:1')).toBe(doc);
    expect(doc).toBeInstanceOf(Y.Doc);
    expect(doc.getMap('models').get('1')).toBeInstanceOf(Y.Map);
  });

  it('loads a project only once for users who join at the same time', async () => {
    const loading = gate();
    backend.nextLoads.push(loading.interruption);

    const joins = [rooms.join('vsum:1', '1'), rooms.join('vsum:1', '1')];
    loading.open();
    const [first, second] = await Promise.all(joins);

    expect(first.doc).toBe(second.doc);
    expect(backend.loads).toEqual(['1']);
  });

  it('gives nobody the document before it is loaded', async () => {
    const loading = gate();
    backend.nextLoads.push(loading.interruption);
    let joined = false;

    const join = rooms.join('vsum:1', '1').then((room) => {
      joined = true;
      return room;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(joined).toBe(false);

    loading.open();
    expect((await join).doc.getMap('models').size).toBe(2);
  });

  it('fails if loading fails, and never writes that document back', async () => {
    backend.nextLoads.push(new BackendError(500, 'status 500'));

    await expect(rooms.join('vsum:1', '1')).rejects.toBeInstanceOf(BackendError);

    expect(docs.has('vsum:1')).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(backend.requests).toEqual([]);
  });

  it('loads again for the next user after loading failed', async () => {
    backend.nextLoads.push(new BackendError(undefined, 'timeout'));
    await expect(rooms.join('vsum:1', '1')).rejects.toThrow('timeout');

    const { doc } = await rooms.join('vsum:1', '1');

    expect(doc.getMap('models').size).toBe(2);
    expect(backend.loads).toEqual(['1', '1']);
  });

  it('drops a room whose project could not be filled into the document, so the next user loads it again', async () => {
    const load = backend.getProject.bind(backend);
    let broken = true;
    backend.getProject = async (projectId) => {
      const project = await load(projectId);
      if (broken) {
        broken = false;
        // Yjs can't store an object with its own constructor key.
        const name = { constructor: 'x' } as unknown as string;
        return { ...project, metaModels: [{ id: 101, sourceId: 1, name }] };
      }
      return project;
    };

    await expect(rooms.join('vsum:1', '1')).rejects.toThrow('Unexpected content type');
    expect(docs.has('vsum:1')).toBe(false);

    const { doc } = await rooms.join('vsum:1', '1');
    expect(doc.getMap('models').size).toBe(2);
  });

  it("logs layout entries it can't store", async () => {
    backend.add('3', { layout: { note: { constructor: 'x' } } });

    await rooms.join('vsum:3', '3');

    expect(logged).toHaveBeenCalledWith("Left out layout entries of vsum:3 that can't be stored: note");
  });

  it('counts a release only once, also if it is called again', async () => {
    const alice = await rooms.join('vsum:1', '1');
    const bob = await rooms.join('vsum:1', '1');

    alice.release();
    alice.release();
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(docs.get('vsum:1')).toBe(bob.doc);
  });
  it('drops a room whose user left right after it was loaded', async () => {
    const room = await rooms.join('vsum:1', '1');

    room.release();
    room.release();

    expect(docs.has('vsum:1')).toBe(false);
    expect(backend.requests).toEqual([]);
  });
});

describe('writing back', () => {
  it('writes a change back after the delay', async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    rename(doc, 'Vehicle');

    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
    expect(backend.requests).toHaveLength(1);
  });

  it("doesn't start a writeback for the server's own changes", async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    setWritebackError(doc, 'Something failed');
    doc.transact(
      () => (doc.getMap('models').get('1') as YMap<unknown>).set('name', 'Vehicle'),
      SERVER_ORIGIN,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(backend.requests).toEqual([]);
  });
  it('creates a new relation once and fills in its backend ID', async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    const relation = addRelation(doc, 50);
    await vi.waitFor(() => expect(relation.get('backendId')).toBe(1000));
    rename(doc, 'Vehicle');
    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));

    expect(backend.changes).toEqual(['create relation 1000', 'rename model 1']);
  });

  it('writes back when the last user leaves, and drops the room afterwards', async () => {
    rooms = createRooms({ backend, writeback: { ...TIMINGS, debounceMs: 60_000, maxWaitMs: 60_000 } });
    const alice = await rooms.join('vsum:1', '1');
    const bob = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Vehicle');

    alice.release();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(backend.requests).toEqual([]);

    bob.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    expect(storedName()).toBe('Vehicle');
  });

  it('keeps the room for a user who comes back during the last writeback', async () => {
    const saving = gate();
    backend.nextSyncs.push(saving.interruption);
    const alice = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Vehicle');
    alice.release();
    await vi.waitFor(() => expect(backend.requests).toHaveLength(1));

    const again = await rooms.join('vsum:1', '1');
    rename(again.doc, 'Truck');
    saving.open();

    expect(again.doc).toBe(alice.doc);
    await vi.waitFor(() => expect(storedName()).toBe('Truck'));
    expect(docs.get('vsum:1')).toBe(again.doc);
    expect(backend.loads).toEqual(['1', '1', '1']); // opening, then after each of the two writebacks
    again.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
  });

  it('reports a rejected writeback in status and keeps the room and its changes', async () => {
    backend.nextSyncs.push(new BackendError(400, 'status 400', 'View names must be unique'));
    const alice = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Vehicle');
    alice.release();

    await vi.waitFor(() =>
      expect(alice.doc.getMap('status').get('writebackError')).toBe(
        'The changes could not be saved: View names must be unique',
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(backend.requests).toHaveLength(1);
    expect(docs.get('vsum:1')).toBe(alice.doc);

    const bob = await rooms.join('vsum:1', '1');
    expect((bob.doc.getMap('models').get('1') as YMap<unknown>).get('name')).toBe('Vehicle');
    rename(bob.doc, 'Car 2');
    await vi.waitFor(() => expect(storedName()).toBe('Car 2'));
    expect(bob.doc.getMap('status').get('writebackError')).toBeNull();
    bob.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
  });

  it('retries a writeback the backend failed, and reports that it is retrying', async () => {
    backend.nextSyncs.push(new BackendError(503, 'status 503'), new BackendError(503, 'status 503'));
    const { doc } = await rooms.join('vsum:1', '1');
    const errors: unknown[] = [];
    doc.getMap('status').observe(() => errors.push(doc.getMap('status').get('writebackError')));

    rename(doc, 'Vehicle');

    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
    expect(backend.requests).toHaveLength(3);
    expect(errors).toEqual([
      'The changes could not be saved yet and are tried again: the backend answered with status 503',
      null,
    ]);
  });

  it('gives the new elements of a writeback whose outcome is unknown their IDs before retrying', async () => {
    timeOutAfterApplyingNextSync();
    const { doc } = await rooms.join('vsum:1', '1');
    const mapping = {
      sourceId: 'a',
      targetId: 'b',
      lowCodeReactionRequestBase: { name: 'composite_reactions' },
    };
    const relation = new Y.Map<unknown>(
      Object.entries({
        backendId: null,
        sourceId: 1,
        targetId: 2,
        reactionFileId: null,
        fineGranular: [mapping],
        softDeleted: false,
        softDeletedVia: null,
      }),
    );

    edit(doc, () => doc.getMap('relations').set('new-relation', relation));

    // Sending the mapping again without its ID would make the backend generate its file again.
    await vi.waitFor(() =>
      expect(relation.get('fineGranular')).toEqual([{ ...mapping, id: 1002, reactionFileStorageId: 1001 }]),
    );
    await vi.waitFor(() => expect(backend.requests).toHaveLength(2));
    expect(backend.changes).toEqual(['create relation 1000', 'create mapping 1002']);
    expect(writebackError(doc)).toBeNull();
  });

  it('gives new elements their IDs before the next writeback if loading after a writeback failed', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    backend.nextLoads.push(new BackendError(500, 'status 500'));
    const view = addView(doc, 'Details');
    await vi.waitFor(() => expect(backend.requests).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(view.get('backendId')).toBeNull();

    // Without its ID, the renamed view would be created again and the old one deleted.
    edit(doc, () => view.set('name', 'Brake details'));

    await vi.waitFor(() => expect(backend.changes).toEqual(['create view 1000', 'update view 1000']));
    expect(view.get('backendId')).toBe(1000);
  });

  it('retries the last writeback when the backend fails, and drops the room only after it succeeded', async () => {
    rooms = createRooms({ backend, writeback: { ...TIMINGS, debounceMs: 60_000, maxWaitMs: 60_000 } });
    backend.nextSyncs.push(new BackendError(503, 'status 503'), new BackendError(503, 'status 503'));
    const alice = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Vehicle');

    alice.release();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(docs.has('vsum:1')).toBe(true);

    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    expect(backend.requests).toHaveLength(3);
  });

  it('tries a rejected writeback once more when the last user leaves', async () => {
    backend.nextSyncs.push(new BackendError(409, 'status 409'));
    const alice = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Vehicle');
    await vi.waitFor(() =>
      expect(writebackError(alice.doc)).toBe(
        'The changes could not be saved: the backend answered with status 409',
      ),
    );

    alice.release();

    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
  });

  it("reports elements it can't read in status instead of writing them back", async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    edit(doc, () => doc.getMap('models').set('1', { name: 'Car' }));

    await vi.waitFor(() =>
      expect(writebackError(doc)).toBe("The changes could not be saved: metamodel 1 can't be read"),
    );
    expect(backend.requests).toEqual([]);
  });
});
describe('flushing', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  beforeEach(() => {
    rooms = createRooms({ backend, writeback: { ...TIMINGS, debounceMs: 60_000, maxWaitMs: 60_000 } });
  });

  it('writes the changes back right away instead of after the delay', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');

    expect(await rooms.flush('vsum:1')).toBeUndefined();

    expect(storedName()).toBe('Vehicle');
  });

  it('does nothing for a project without a room', async () => {
    expect(await rooms.flush('vsum:1')).toBeUndefined();

    expect(backend.loads).toEqual([]);
    expect(backend.requests).toEqual([]);
  });

  it('writes nothing if nothing changed', async () => {
    await rooms.join('vsum:1', '1');

    expect(await rooms.flush('vsum:1')).toBeUndefined();

    expect(backend.requests).toEqual([]);
  });

  it('waits for a running writeback and then writes the changes made meanwhile', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    const saving = gate();
    backend.nextSyncs.push(saving.interruption);
    rename(doc, 'Vehicle');
    void rooms.flush('vsum:1');
    await vi.waitFor(() => expect(backend.requests).toHaveLength(1));
    rename(doc, 'Truck');

    const flushing = rooms.flush('vsum:1');
    saving.open();

    expect(await flushing).toBeUndefined();
    expect(storedName()).toBe('Truck');
  });

  it('resolves with the reason if the backend rejects the changes, and writes them again next time', async () => {
    backend.nextSyncs.push(new BackendError(400, 'status 400', 'View names must be unique'));
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');

    expect(await rooms.flush('vsum:1')).toBe('View names must be unique');
    expect(storedName()).toBe('Car');

    expect(await rooms.flush('vsum:1')).toBeUndefined();
    expect(storedName()).toBe('Vehicle');
    expect(writebackError(doc)).toBeNull();
  });

  it('resolves with the reason if the backend failed, and keeps retrying', async () => {
    backend.nextSyncs.push(new BackendError(503, 'status 503'));
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');

    expect(await rooms.flush('vsum:1')).toBe('the backend answered with status 503');

    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
  });

  it('reports no failure once a reload discarded the rejected changes', async () => {
    backend.nextSyncs.push(new BackendError(400, 'status 400', 'View names must be unique'));
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');
    expect(await rooms.flush('vsum:1')).toBe('View names must be unique');

    await rooms.reload('vsum:1');

    expect(await rooms.flush('vsum:1')).toBeUndefined();
    expect(storedName()).toBe('Car');
  });

  it('waits for a running reload, after which the backend has everything', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    const loading = gate();
    backend.nextLoads.push(loading.interruption);
    rename(doc, 'Mine');
    void rooms.reload('vsum:1');

    let flushed = false;
    const flushing = rooms.flush('vsum:1').then((error) => {
      flushed = true;
      return error;
    });
    await sleep(50);
    expect(flushed).toBe(false);
    loading.open();

    expect(await flushing).toBeUndefined();
    expect(backend.requests).toEqual([]);
    expect(storedName()).toBe('Car');
  });
});

describe('writing back a metamodel a client added', () => {
  const SLOW = { ...TIMINGS, debounceMs: 60_000, maxWaitMs: 60_000 };
  const stored = (sourceId: number) => backend.projects.get('1')?.metaModels.find((model) => model.sourceId === sourceId);
  const addModel = (doc: Doc, key: string) =>
    edit(doc, () =>
      doc.getMap('models').set(key, new Y.Map<unknown>(Object.entries({ name: 'Seat', softDeleted: false, softDeletedVia: null }))),
    );
  const model = (doc: Doc, key: string) => doc.getMap('models').get(key) as YMap<unknown>;

  it("happens right away, and the document gets the IDs of the project's copy", async () => {
    rooms = createRooms({ backend, writeback: SLOW });
    const { doc } = await rooms.join('vsum:1', '1');

    addModel(doc, '3');

    await vi.waitFor(() => expect(stored(3)).toBeDefined());
    await vi.waitFor(() => expect(model(doc, '3').get('ecoreFileId')).toBe(stored(3)?.ecoreFileId));
    expect(model(doc, '3').get('projectMetaModelId')).toBe(stored(3)?.id);
    expect(model(doc, '3').get('genModelFileId')).toBe(stored(3)?.genModelFileId);
  });

  it('happens right away also for a metamodel that is restored after its deletion was written back', async () => {
    rooms = createRooms({ backend, writeback: { ...TIMINGS, debounceMs: 400, maxWaitMs: 400 } });
    const { doc } = await rooms.join('vsum:1', '1');
    edit(doc, () => model(doc, '2').set('softDeleted', true));
    await vi.waitFor(() => expect(stored(2)).toBeUndefined());

    edit(doc, () => model(doc, '2').set('softDeleted', false));

    // Well before the 400 ms the deletion waited.
    await vi.waitFor(() => expect(stored(2)).toBeDefined(), { timeout: 150 });
    await vi.waitFor(() => expect(model(doc, '2').get('projectMetaModelId')).toBe(stored(2)?.id), { timeout: 150 });
  });

  it('includes the other changes that were waiting', async () => {
    rooms = createRooms({ backend, writeback: SLOW });
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');

    addModel(doc, '3');

    await vi.waitFor(() => expect(stored(3)).toBeDefined());
    expect(storedName()).toBe('Vehicle');
    expect(backend.requests).toHaveLength(1);
  });

  it('does not hurry other changes', async () => {
    rooms = createRooms({ backend, writeback: SLOW });
    const { doc } = await rooms.join('vsum:1', '1');

    rename(doc, 'Vehicle');
    edit(doc, () => model(doc, '2').set('softDeleted', true));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(backend.requests).toEqual([]);
  });
});

describe('closing', () => {
  it('writes back all rooms and drops them', async () => {
    backend.add('2');
    rooms = createRooms({ backend, writeback: { ...TIMINGS, debounceMs: 60_000, maxWaitMs: 60_000 } });
    const first = await rooms.join('vsum:1', '1');
    const second = await rooms.join('vsum:2', '2');
    rename(first.doc, 'Vehicle');
    edit(second.doc, (doc) => (doc.getMap('layout').get('metaModels') as YMap<unknown>).set('9', { x: 1, y: 2 }));

    await rooms.closeAll(1000);

    expect(storedName()).toBe('Vehicle');
    expect(backend.projects.get('2')?.layout).toEqual({ metaModels: { '9': { x: 1, y: 2 } }, reactions: {} });
    expect(docs.has('vsum:1') || docs.has('vsum:2')).toBe(false);
  });

  it('gives up waiting after the timeout and says what was lost', async () => {
    backend.nextSyncs.push(gate().interruption);
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');

    await rooms.closeAll(50);

    expect(docs.has('vsum:1')).toBe(false);
    expect(logged).toHaveBeenCalledWith('The latest changes of vsum:1 could not be saved before shutting down');
  });

  it('tries the last writeback only once, without announcing a retry', async () => {
    backend.nextSyncs.push(new BackendError(503, 'status 503'));
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');

    await rooms.closeAll(1000);

    expect(logged).toHaveBeenCalledWith('Writing back vsum:1 failed: status 503');
    expect(backend.requests).toHaveLength(1);
  });

  it('rejects users who join afterwards', async () => {
    await rooms.closeAll(1000);

    await expect(rooms.join('vsum:1', '1')).rejects.toBeInstanceOf(RoomsClosedError);
  });

  it('rejects users whose project was still loading', async () => {
    const loading = gate();
    backend.nextLoads.push(loading.interruption);
    const join = rooms.join('vsum:1', '1');

    await rooms.closeAll(10);
    loading.open();

    await expect(join).rejects.toBeInstanceOf(RoomsClosedError);
    expect(docs.has('vsum:1')).toBe(false);
  });
});

describe('isRetryable', () => {
  it.each([
    [new BackendError(undefined, 'timeout'), true],
    [new BackendError(500, 'status 500'), true],
    [new BackendError(503, 'status 503'), true],
    [new BackendError(429, 'status 429'), true],
    [new ServiceTokenError('Keycloak is not available'), true],
    [new BackendError(400, 'status 400'), false],
    [new BackendError(401, 'status 401'), false],
    [new BackendError(404, 'status 404'), false],
    [new BackendError(409, 'status 409'), false],
    [new Error('bug'), false],
  ])('%s → %s', (error, retryable) => {
    expect(isRetryable(error)).toBe(retryable);
  });
});


describe('regenerating and closing', () => {
  it('regenerates a mapping once, also if the first writeback failed', async () => {
    const mapping = (regenerate: boolean) => ({
      id: 81,
      sourceId: 'a',
      targetId: 'b',
      reactionFileStorageId: 60,
      lowCodeReactionRequestBase: { name: 'composite_reactions', regenerate },
    });
    backend.add('1', {
      metaModels: [{ id: 101, sourceId: 1, name: 'Car' }, { id: 102, sourceId: 2, name: 'Brake' }],
      relations: [
        { id: 7, sourceId: 1, targetId: 2, reactionFileStorageId: 50, fineGranularMetaModelRelationSet: [mapping(false)] },
      ],
    });
    backend.nextSyncs.push(new BackendError(503, 'status 503'));
    const { doc } = await rooms.join('vsum:1', '1');
    const relation = doc.getMap('relations').get('7') as YMap<unknown>;

    edit(doc, () => relation.set('fineGranular', [mapping(true)]));
    await vi.waitFor(() => expect(relation.get('fineGranular')).toEqual([mapping(false)]));
    rename(doc, 'Vehicle');
    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));

    // Kept after the failed writeback, so that the retry regenerated the file; set back to false after
    // the successful one, so that the next writeback didn't regenerate it again.
    expect(backend.changes).toEqual(['regenerate mapping 81', 'rename model 1']);
  });

  it('tries a rejected writeback once more when shutting down', async () => {
    backend.nextSyncs.push(new BackendError(409, 'status 409'));
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');
    await vi.waitFor(() =>
      expect(writebackError(doc)).toBe('The changes could not be saved: the backend answered with status 409'),
    );

    await rooms.closeAll(1000);

    expect(storedName()).toBe('Vehicle');
    expect(backend.requests).toHaveLength(2);
  });
});

describe('epochs', () => {
  const epochOf = (doc: Doc) => doc.getMap('status').get('epoch');
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('gives each new room a random epoch in status, set by the server', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    backend.add('2');
    const other = await rooms.join('vsum:2', '2');

    expect(epochOf(doc)).toMatch(UUID);
    expect(epochOf(other.doc)).toMatch(UUID);
    expect(epochOf(other.doc)).not.toBe(epochOf(doc));
  });

  it('gives a room a new epoch when it is created again after its kept document expired', async () => {
    const first = await rooms.join('vsum:1', '1');
    const epoch = epochOf(first.doc);
    first.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    expireDroppedRooms();

    const second = await rooms.join('vsum:1', '1');

    expect(epochOf(second.doc)).toMatch(UUID);
    expect(epochOf(second.doc)).not.toBe(epoch);
  });

  it("sets the epoch with the server's origin, so it starts no writeback and is never written back", async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle');

    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));

    expect(JSON.stringify(backend.requests)).not.toContain(String(epochOf(doc)));
  });

  it('lets a document of the current room join with its epoch', async () => {
    const alice = await rooms.join('vsum:1', '1');

    const again = await rooms.join('vsum:1', '1', String(epochOf(alice.doc)));

    expect(again.doc).toBe(alice.doc);
  });

  it('rejects a document whose room no longer exists, without loading the project', async () => {
    const alice = await rooms.join('vsum:1', '1');
    const epoch = String(epochOf(alice.doc));
    alice.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    expireDroppedRooms();

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);

    expect(backend.loads).toEqual(['1']);
    expect(docs.has('vsum:1')).toBe(false);
  });

  it('rejects a document of an earlier room after the room was created again', async () => {
    const alice = await rooms.join('vsum:1', '1');
    const epoch = String(epochOf(alice.doc));
    alice.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    expireDroppedRooms();
    const bob = await rooms.join('vsum:1', '1');

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);

    // The rejected join doesn't count as a user: when Bob leaves, the room is dropped.
    bob.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
  });

  it('lets a document join its room while that waits for its last writeback', async () => {
    const saving = gate();
    backend.nextSyncs.push(saving.interruption);
    const alice = await rooms.join('vsum:1', '1');
    const epoch = String(epochOf(alice.doc));
    rename(alice.doc, 'Vehicle');
    alice.release();
    await vi.waitFor(() => expect(backend.requests).toHaveLength(1));

    const again = await rooms.join('vsum:1', '1', epoch);
    saving.open();

    expect(again.doc).toBe(alice.doc);
    again.release();
  });

  it('keeps the epoch of a room when its project is reloaded', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    const epoch = String(epochOf(doc));
    setWritebackError(doc, 'The changes could not be saved');
    backend.projects.get('1')!.metaModels[0].name = 'Vehicle';

    await rooms.reload('vsum:1');

    expect(epochOf(doc)).toBe(epoch);
    const again = await rooms.join('vsum:1', '1', epoch);
    expect(again.doc).toBe(doc);
  });

  it('checks the epoch, not what a client wrote into status', async () => {
    const alice = await rooms.join('vsum:1', '1');
    edit(alice.doc, () => alice.doc.getMap('status').set('epoch', 'forged'));

    await expect(rooms.join('vsum:1', '1', 'forged')).rejects.toBeInstanceOf(OutdatedDocumentError);
  });
});

describe('dropped rooms', () => {
  const epochOf = (doc: Doc) => String(doc.getMap('status').get('epoch'));
  const nameIn = (doc: Doc, key: string) => (doc.getMap('models').get(key) as YMap<unknown>).get('name');

  /** Joins, keeps a copy of the document as a client would, leaves and waits for the drop. */
  async function leaveWithCopy(roomName = 'vsum:1', projectId = '1'): Promise<{ copy: Doc; epoch: string }> {
    const joined = await rooms.join(roomName, projectId);
    const copy = new Y.Doc();
    Y.applyUpdate(copy, Y.encodeStateAsUpdate(joined.doc));
    joined.release();
    await vi.waitFor(() => expect(docs.has(roomName)).toBe(false));
    return { copy, epoch: epochOf(copy) };
  }

  /** Sends what a client's document has and the room's doesn't, as y-websocket's sync does. */
  function sync(from: Doc, to: Doc): void {
    Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'client');
  }

  it('opens a room again from the document it had when it was dropped, with the same epoch', async () => {
    const alice = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Vehicle');
    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
    const epoch = epochOf(alice.doc);
    alice.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    const bob = await rooms.join('vsum:1', '1');

    expect(epochOf(bob.doc)).toBe(epoch);
    expect(nameIn(bob.doc, '1')).toBe('Vehicle');
    expect(backend.loads).toEqual(['1', '1', '1']); // loaded for Bob too, see the next test
  });

  it('merges the changes a client made offline while its room was dropped, and writes them back', async () => {
    const { copy, epoch } = await leaveWithCopy();
    rename(copy, 'Renamed offline');

    const again = await rooms.join('vsum:1', '1', epoch);
    sync(copy, again.doc);

    await vi.waitFor(() => expect(storedName()).toBe('Renamed offline'));
    expect(backend.projects.get('1')?.metaModels.map((model) => model.sourceId)).toEqual([1, 2]);
    expect(nameIn(again.doc, '2')).toBe('Brake');
  });

  it('applies the changes the backend got meanwhile before anyone joins, without writing them back', async () => {
    const { copy, epoch } = await leaveWithCopy();
    backend.projects.get('1')!.metaModels[1].name = 'Brakes'; // e.g. a version restore
    rename(copy, 'Renamed offline');
    const requests = backend.requests.length;

    const again = await rooms.join('vsum:1', '1', epoch);

    expect(nameIn(again.doc, '2')).toBe('Brakes');
    expect(nameIn(again.doc, '1')).toBe('Car');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(backend.requests).toHaveLength(requests);
    sync(copy, again.doc);
    await vi.waitFor(() => expect(storedName()).toBe('Renamed offline'));
    expect(backend.projects.get('1')?.metaModels[1].name).toBe('Brakes');
  });

  it('keeps the document of a dropped room until it expires', async () => {
    const { epoch } = await leaveWithCopy();
    now += DEFAULT_DORMANT_ROOMS.ttlMs - 1;
    const again = await rooms.join('vsum:1', '1', epoch);
    again.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    now += DEFAULT_DORMANT_ROOMS.ttlMs - 1; // measured from the last drop
    (await rooms.join('vsum:1', '1', epoch)).release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    now += DEFAULT_DORMANT_ROOMS.ttlMs;

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);
    expect(epochOf((await rooms.join('vsum:1', '1')).doc)).not.toBe(epoch);
  });

  it('keeps the documents of at most maxRooms dropped rooms, forgetting the oldest first', async () => {
    await rooms.closeAll(1000);
    rooms = createRooms({ backend, writeback: TIMINGS, dormantRooms: { maxRooms: 2, now: () => now } });
    backend.add('2');
    backend.add('3');
    const first = await leaveWithCopy('vsum:1', '1');
    const second = await leaveWithCopy('vsum:2', '2');
    const third = await leaveWithCopy('vsum:3', '3');

    await expect(rooms.join('vsum:1', '1', first.epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);
    await expect(rooms.join('vsum:2', '2', second.epoch)).resolves.toBeDefined();
    await expect(rooms.join('vsum:3', '3', third.epoch)).resolves.toBeDefined();
  });

  it('keeps no documents with a ttlMs of 0', async () => {
    await rooms.closeAll(1000);
    rooms = createRooms({ backend, writeback: TIMINGS, dormantRooms: { ttlMs: 0, now: () => now } });
    const { epoch } = await leaveWithCopy();

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);
  });

  it('forgets the document if opening the room again finds the project gone, so a restored one starts anew', async () => {
    const { epoch } = await leaveWithCopy();
    backend.missing.add('1');
    await expect(rooms.join('vsum:1', '1')).rejects.toBeInstanceOf(BackendError);

    backend.missing.delete('1'); // restored

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);
    expect(epochOf((await rooms.join('vsum:1', '1')).doc)).not.toBe(epoch);
  });

  it('keeps the document if opening the room again fails for another reason', async () => {
    const { copy, epoch } = await leaveWithCopy();
    backend.nextLoads.push(new BackendError(503, 'status 503'));
    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(BackendError);

    const again = await rooms.join('vsum:1', '1', epoch);

    rename(copy, 'Renamed offline');
    sync(copy, again.doc);
    await vi.waitFor(() => expect(storedName()).toBe('Renamed offline'));
  });

  it('keeps the document of a project moved to the trash while its room was dropped, for a restore', async () => {
    const { copy, epoch } = await leaveWithCopy();
    backend.missing.add('1'); // moved to the trash; the close notification finds no room
    await expect(rooms.remove('vsum:1')).resolves.toBe(false);
    backend.missing.delete('1'); // restored

    const again = await rooms.join('vsum:1', '1', epoch);

    expect(epochOf(again.doc)).toBe(epoch);
    rename(copy, 'Renamed offline');
    sync(copy, again.doc);
    await vi.waitFor(() => expect(storedName()).toBe('Renamed offline'));
  });

  it('keeps a newer document when a late 404 fails an earlier opening of the room', async () => {
    const { copy, epoch } = await leaveWithCopy();
    let answer404 = () => {};
    const answer = new Promise<void>((_, reject) => {
      answer404 = () => reject(new BackendError(404, 'The backend answered GET with status 404'));
    });
    backend.nextLoads.push({ gate: answer }); // the backend's 404 for this load arrives late
    const late = rooms.join('vsum:1', '1', epoch);
    backend.missing.add('1');
    await rooms.remove('vsum:1');
    backend.missing.delete('1'); // restored
    (await rooms.join('vsum:1', '1', epoch)).release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    answer404();
    await expect(late).rejects.toBeInstanceOf(BackendError);

    const again = await rooms.join('vsum:1', '1', epoch);
    rename(copy, 'Renamed offline');
    sync(copy, again.doc);
    await vi.waitFor(() => expect(storedName()).toBe('Renamed offline'));
  });

  it('forgets the kept document once the room is opened again from it, so an unconfirmed drop keeps none', async () => {
    const { epoch } = await leaveWithCopy();
    const again = await rooms.join('vsum:1', '1', epoch);
    // The writeback succeeds, but loading the project after it fails.
    backend.nextLoads.push(new BackendError(503, 'status 503'));
    rename(again.doc, 'Vehicle');
    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
    again.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);
  });

  it('forgets the kept document once the room is opened again from it, so a removed room starts anew', async () => {
    const { epoch } = await leaveWithCopy();
    const again = await rooms.join('vsum:1', '1', epoch);
    backend.missing.add('1');
    expect(await rooms.remove('vsum:1')).toBe(true);
    again.release();
    backend.missing.delete('1'); // restored

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);
  });

  it('never lets an old epoch into a new room when the kept document expires during the join', async () => {
    await rooms.closeAll(1000);
    let ticking = false;
    rooms = createRooms({ backend, writeback: TIMINGS, dormantRooms: { now: () => (ticking ? now++ : now) } });
    const { epoch } = await leaveWithCopy();
    now += DEFAULT_DORMANT_ROOMS.ttlMs - 1;
    ticking = true;

    const again = await rooms.join('vsum:1', '1', epoch);

    expect(epochOf(again.doc)).toBe(epoch);
  });

  it('keeps the documents of dropped rooms for a day, of at most 500 projects and for a week by default', async () => {
    expect(DEFAULT_DORMANT_ROOMS).toMatchObject({
      ttlMs: 24 * 60 * 60 * 1000,
      maxRooms: 500,
      maxAgeMs: 7 * 24 * 60 * 60 * 1000,
    });
    const { epoch } = await leaveWithCopy();
    now += 24 * 60 * 60 * 1000 - 1; // offline for almost a day

    await expect(rooms.join('vsum:1', '1', epoch)).resolves.toBeDefined();
  });

  it('does not let a kept document grow when users only open the project', async () => {
    const first = await leaveWithCopy();
    const size = Y.encodeStateAsUpdate(first.copy).length;
    for (let i = 0; i < 5; i++) {
      now += 60 * 60 * 1000;
      const { copy, epoch } = await leaveWithCopy();
      expect(epoch).toBe(first.epoch);
      expect(Y.encodeStateAsUpdate(copy).length).toBe(size);
    }
  });

  it('loads the project into a new document once the kept one is older than maxAgeMs', async () => {
    const hour = 60 * 60 * 1000;
    await rooms.closeAll(1000);
    rooms = createRooms({ backend, writeback: TIMINGS, dormantRooms: { maxAgeMs: 3 * hour, now: () => now } });
    const { epoch } = await leaveWithCopy();
    now += 2 * hour;
    (await rooms.join('vsum:1', '1', epoch)).release(); // still kept when dropped again
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    now += hour;
    (await rooms.join('vsum:1', '1', epoch)).release(); // now 3 hours old: not kept again
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);
    expect(epochOf((await rooms.join('vsum:1', '1')).doc)).not.toBe(epoch);
  });

  describe('keep what a live room keeps if the backend did not change the project meanwhile', () => {
    /** Changes Alice's document, waits for the writeback, drops the room, edits a copy offline and comes back. */
    async function offline(setup: (doc: Doc) => void, change: (copy: Doc) => void): Promise<Doc> {
      const alice = await rooms.join('vsum:1', '1');
      setup(alice.doc);
      await new Promise((resolve) => setTimeout(resolve, 150));
      const copy = new Y.Doc();
      Y.applyUpdate(copy, Y.encodeStateAsUpdate(alice.doc));
      alice.release();
      await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
      change(copy);
      const again = await rooms.join('vsum:1', '1', epochOf(copy));
      sync(copy, again.doc);
      sync(again.doc, copy);
      return again.doc;
    }
    const draft = (fields: Record<string, unknown>) =>
      new Y.Map<unknown>(
        Object.entries({ backendId: null, softDeleted: false, softDeletedVia: null, ...fields }),
      );
    const fieldOf = (doc: Doc, map: string, key: string) => doc.getMap(map).get(key) as YMap<unknown>;

    it('restores a deleted metamodel restored offline', async () => {
      await offline(
        (doc) => edit(doc, () => fieldOf(doc, 'models', '2').set('softDeleted', true)),
        (copy) => edit(copy, () => fieldOf(copy, 'models', '2').set('softDeleted', false)),
      );

      await vi.waitFor(() => expect(backend.projects.get('1')?.metaModels.map((m) => m.sourceId)).toEqual([1, 2]));
    });

    it('writes back a draft relation that got its reaction file offline', async () => {
      await offline(
        (doc) => edit(doc, () =>
          doc.getMap('relations').set('draft', draft({ sourceId: 1, targetId: 2, reactionFileId: null, fineGranular: [] })),
        ),
        (copy) => edit(copy, () => fieldOf(copy, 'relations', 'draft').set('reactionFileId', 55)),
      );

      await vi.waitFor(() =>
        expect(backend.projects.get('1')?.relations.map((r) => r.reactionFileStorageId)).toEqual([55]),
      );
    });

    it('writes back a draft view that got its file offline', async () => {
      await offline(
        (doc) => edit(doc, () =>
          doc.getMap('views').set(
            'draft',
            draft({ name: 'V', description: new Y.Text(), fileStorageId: null, metaModelIds: [1] }),
          ),
        ),
        (copy) => edit(copy, () => fieldOf(copy, 'views', 'draft').set('fileStorageId', 70)),
      );

      await vi.waitFor(() => expect(backend.projects.get('1')?.views.map((v) => v.name)).toEqual(['V']));
    });

    it('keeps a mapping added offline to a relation whose mappings the backend has', async () => {
      for (let i = 0; i < 6; i++) {
        await rooms.closeAll(1000);
        backend = new FakeProjects();
        backend.add('1', { metaModels: [{ id: 101, sourceId: 1, name: 'Car' }, { id: 102, sourceId: 2, name: 'Brake' }] });
        rooms = createRooms({ backend, writeback: TIMINGS, dormantRooms: { now: () => now } });
        await offline(
          (doc) => edit(doc, () =>
            doc.getMap('relations').set(
              'relation',
              draft({
                sourceId: 1,
                targetId: 2,
                reactionFileId: null,
                fineGranular: [{ sourceId: 'a', targetId: 'b', reactionFileStorageId: 60 }],
              }),
            ),
          ),
          (copy) => edit(copy, () => {
            const relation = fieldOf(copy, 'relations', 'relation');
            relation.set('fineGranular', [
              ...(relation.get('fineGranular') as unknown[]),
              { sourceId: 'c', targetId: 'd', reactionFileStorageId: 61 },
            ]);
          }),
        );

        await vi.waitFor(() =>
          expect(
            (backend.projects.get('1')?.relations[0]?.fineGranularMetaModelRelationSet ?? []).map(
              (m) => m.reactionFileStorageId,
            ),
          ).toContain(61),
        );
      }
    }, 20_000);

    it('keeps a deleted metamodel deleted when only fields the document lacks changed', async () => {
      const get = backend.getProject.bind(backend);
      const doc = await offline(
        (alice) => edit(alice, () => fieldOf(alice, 'models', '2').set('softDeleted', true)),
        () => {
          backend.getProject = async (id) => ({ ...(await get(id)), updatedAt: 'later' });
        },
      );

      expect(fieldOf(doc, 'models', '2').get('softDeleted')).toBe(true);
    });

    it("applies the backend's state if a reload was cut short when the room was dropped", async () => {
      const alice = await rooms.join('vsum:1', '1');
      const epoch = epochOf(alice.doc);
      void rooms.reload('vsum:1'); // nothing changed, but the reload drops what wasn't written back
      rename(alice.doc, 'Unsaved');
      alice.release();
      await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
      const requests = backend.requests.length;

      const again = await rooms.join('vsum:1', '1', epoch);

      expect(nameIn(again.doc, '1')).toBe('Car');
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(backend.requests).toHaveLength(requests);
    });
  });

  it("keeps no document if the backend's state after the last writeback isn't in it", async () => {
    const alice = await rooms.join('vsum:1', '1');
    const epoch = epochOf(alice.doc);
    // The writeback succeeds, but loading the project after it fails.
    backend.nextLoads.push(new BackendError(503, 'status 503'));
    rename(alice.doc, 'Vehicle');
    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
    alice.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    await expect(rooms.join('vsum:1', '1', epoch)).rejects.toBeInstanceOf(OutdatedDocumentError);
  });
});

describe('reloading', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const nameIn = (doc: Doc) => (doc.getMap('models').get('1') as YMap<unknown>).get('name');
  /** Renames metamodel 1 in the backend, outside the document. */
  const renameInBackend = (name: string) => {
    backend.projects.get('1')!.metaModels[0].name = name;
  };

  it('does nothing for a project without a room', async () => {
    await rooms.reload('vsum:1');

    expect(backend.loads).toEqual([]);
    expect(docs.has('vsum:1')).toBe(false);
  });

  it('brings changes made outside the document into it, in the same document', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    renameInBackend('Vehicle');

    await rooms.reload('vsum:1');

    expect(nameIn(doc)).toBe('Vehicle');
    expect(docs.get('vsum:1')).toBe(doc);
    expect(backend.loads).toEqual(['1', '1']);
  });

  it('cancels the pending writeback and drops the changes made since the last one', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Mine');
    renameInBackend('Theirs');

    await rooms.reload('vsum:1');
    await sleep(300);

    expect(backend.requests).toEqual([]);
    expect(nameIn(doc)).toBe('Theirs');
    expect(storedName()).toBe('Theirs');
  });

  it('starts no writeback between the notification and the end of the reload', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    const loading = gate();
    backend.nextLoads.push(loading.interruption);

    const reloading = rooms.reload('vsum:1');
    rename(doc, 'During the reload');
    await sleep(300); // longer than the debounce delay and the maximum wait
    expect(backend.requests).toEqual([]);
    loading.open();
    await reloading;
    await sleep(100);

    expect(backend.requests).toEqual([]);
    expect(nameIn(doc)).toBe('Car');
  });

  it('waits for a running writeback before loading the project', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    const saving = gate();
    backend.nextSyncs.push(saving.interruption);
    rename(doc, 'Mine');
    await vi.waitFor(() => expect(backend.requests).toHaveLength(1));

    const reloading = rooms.reload('vsum:1');
    await sleep(50);
    expect(backend.loads).toEqual(['1']);
    saving.open();
    await reloading;

    // Opening, the IDs after the writeback, then the reload.
    expect(backend.loads).toEqual(['1', '1', '1']);
    expect(nameIn(doc)).toBe('Mine');
    expect(backend.requests).toHaveLength(1);
  });

  it('writes changes made after the reload back as usual, and only those', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    renameInBackend('Vehicle');
    backend.projects.get('1')!.metaModels[1].name = 'Disc brake';
    await rooms.reload('vsum:1');

    rename(doc, 'Truck');

    await vi.waitFor(() => expect(storedName()).toBe('Truck'));
    expect(backend.changes).toEqual(['rename model 1']);
  });

  it('clears the writeback error, which was about the dropped changes', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    setWritebackError(doc, 'The changes could not be saved: View names must be unique');

    await rooms.reload('vsum:1');

    expect(writebackError(doc)).toBeNull();
  });

  it('reloads a project that was still loading once it is loaded', async () => {
    const loading = gate();
    backend.nextLoads.push(loading.interruption);
    const joining = rooms.join('vsum:1', '1');

    const reloading = rooms.reload('vsum:1');
    loading.open();
    await joining;
    await reloading;

    expect(backend.loads).toEqual(['1', '1']);
  });

  it('reloads once more if the backend changes the project again during a reload', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    const loading = gate();
    backend.nextLoads.push(loading.interruption);

    const first = rooms.reload('vsum:1');
    await vi.waitFor(() => expect(backend.loads).toHaveLength(2)); // the reload is loading
    renameInBackend('Second');
    const second = rooms.reload('vsum:1');
    const third = rooms.reload('vsum:1');
    loading.open();
    await Promise.all([first, second, third]);

    expect(backend.loads).toEqual(['1', '1', '1']);
    expect(nameIn(doc)).toBe('Second');
  });

  it('loads only once for notifications that arrive before the reload started loading', async () => {
    await rooms.join('vsum:1', '1');

    await Promise.all([rooms.reload('vsum:1'), rooms.reload('vsum:1'), rooms.reload('vsum:1')]);

    expect(backend.loads).toEqual(['1', '1']);
  });

  it('retries loading with a growing delay, tells the users, and still writes nothing meanwhile', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    backend.nextLoads.push(new BackendError(503, 'status 503'), new BackendError(undefined, 'timeout'));
    renameInBackend('Vehicle');
    const errors: unknown[] = [];
    doc.getMap('status').observe(() => errors.push(writebackError(doc)));

    const reloading = rooms.reload('vsum:1');
    rename(doc, 'Mine');
    await reloading;
    await sleep(100);

    expect(backend.loads).toEqual(['1', '1', '1', '1']);
    expect(nameIn(doc)).toBe('Vehicle');
    expect(backend.requests).toEqual([]);
    expect(errors).toEqual([
      'Changes made outside this document could not be loaded yet, so nothing is saved until they are: the backend answered with status 503',
      'Changes made outside this document could not be loaded yet, so nothing is saved until they are: the backend is not available',
      null,
    ]);
    expect(logged.mock.calls.flat().join(' ')).toContain('Reloading vsum:1 failed, trying again in 10 ms');
  });

  it('drops a room nobody uses anymore instead of reloading it, without writing it back', async () => {
    backend.nextSyncs.push(new BackendError(400, 'status 400'), new BackendError(400, 'status 400'));
    const alice = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Rejected');
    await vi.waitFor(() => expect(writebackError(alice.doc)).not.toBeNull());
    alice.release(); // tries the rejected writeback once more
    await vi.waitFor(() => expect(backend.requests).toHaveLength(2));
    expect(docs.has('vsum:1')).toBe(true); // kept, since its changes were rejected
    const loads = backend.loads.length;

    await rooms.reload('vsum:1');

    expect(docs.has('vsum:1')).toBe(false);
    expect(backend.loads).toHaveLength(loads);
    expect(backend.requests).toHaveLength(2);
    const bob = await rooms.join('vsum:1', '1');
    expect(nameIn(bob.doc)).toBe('Car');
  });

  it('drops the room if its last user leaves during the reload', async () => {
    const alice = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Mine');
    const loading = gate();
    backend.nextLoads.push(loading.interruption);

    const reloading = rooms.reload('vsum:1');
    alice.release();
    loading.open();
    await reloading;

    expect(docs.has('vsum:1')).toBe(false);
    expect(backend.requests).toEqual([]);
  });

  it('stops waiting for the next attempt when the server shuts down', async () => {
    rooms = createRooms({ backend, writeback: { ...TIMINGS, minRetryDelayMs: 60_000, maxRetryDelayMs: 60_000 } });
    await rooms.join('vsum:1', '1');
    backend.nextLoads.push(new BackendError(503, 'status 503'));
    const reloading = rooms.reload('vsum:1');
    await vi.waitFor(() => expect(backend.loads).toHaveLength(2)); // failed, waits 60 s

    await rooms.closeAll(1000);
    await reloading;

    expect(backend.loads).toHaveLength(2);
    expect(backend.requests).toEqual([]);
  });

  it('stops when the server shuts down, without writing the room back', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Mine');
    const loading = gate();
    backend.nextLoads.push(loading.interruption);

    const reloading = rooms.reload('vsum:1');
    await rooms.closeAll(1000);
    loading.open();
    await reloading;

    expect(backend.requests).toEqual([]);
    expect(docs.has('vsum:1')).toBe(false);
  });
});

describe('removing', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** The project is in the trash or deleted: the backend answers `404` for it. */
  const removeInBackend = () => backend.missing.add('1');
  const nameIn = (doc: Doc) => (doc.getMap('models').get('1') as YMap<unknown>).get('name');

  it('does nothing for a project without a room, without asking the backend', async () => {
    expect(await rooms.remove('vsum:1')).toBe(false);

    expect(backend.loads).toEqual([]);
    expect(docs.has('vsum:1')).toBe(false);
  });

  it('drops the room once the backend confirmed the removal, and never writes back its changes', async () => {
    const alice = await rooms.join('vsum:1', '1');
    const bob = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Not saved yet');
    removeInBackend();

    expect(await rooms.remove('vsum:1')).toBe(true);
    expect(docs.has('vsum:1')).toBe(false);
    alice.release();
    bob.release();
    await sleep(300); // longer than the debounce delay and the maximum wait

    expect(backend.requests).toEqual([]);
    expect(backend.loads).toEqual(['1', '1']); // opening, then asking whether it is gone
    expect(storedName()).toBe('Car');
  });

  it('keeps the room of a project the backend still has, e.g. a late notification after a restore', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Mine');

    expect(await rooms.remove('vsum:1')).toBe(false);

    expect(docs.get('vsum:1')).toBe(doc);
    await vi.waitFor(() => expect(storedName()).toBe('Mine')); // still written back
  });

  it('keeps the room if the backend cannot be asked', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    backend.nextLoads.push(new BackendError(503, 'status 503'));

    await expect(rooms.remove('vsum:1')).rejects.toThrow(BackendError);

    expect(docs.get('vsum:1')).toBe(doc);
  });

  it('does not retry a writeback that was running and failed', async () => {
    const { doc, release } = await rooms.join('vsum:1', '1');
    let openGate = () => {};
    const saving = new Promise<void>((resolve) => (openGate = resolve));
    const send = backend.syncChanges.bind(backend);
    // Every writeback waits for the gate, then fails as if the backend had failed: that is retried.
    backend.syncChanges = async (projectId, changes) => {
      await send(projectId, changes);
      await saving;
      throw new BackendError(503, 'status 503');
    };
    rename(doc, 'Mine');
    await vi.waitFor(() => expect(backend.requests).toHaveLength(1));
    removeInBackend();

    expect(await rooms.remove('vsum:1')).toBe(true);
    openGate();
    release();
    await sleep(300); // several retry delays

    expect(backend.requests).toHaveLength(1);
    expect(backend.loads).toHaveLength(2); // opening, then the check
  });

  it('drops a room that was kept because the backend rejected its changes', async () => {
    backend.nextSyncs.push(new BackendError(400, 'status 400'), new BackendError(400, 'status 400'));
    const alice = await rooms.join('vsum:1', '1');
    rename(alice.doc, 'Rejected');
    await vi.waitFor(() => expect(writebackError(alice.doc)).not.toBeNull());
    alice.release(); // tries the rejected writeback once more
    await vi.waitFor(() => expect(backend.requests).toHaveLength(2));
    expect(docs.has('vsum:1')).toBe(true);
    removeInBackend();

    expect(await rooms.remove('vsum:1')).toBe(true);

    expect(docs.has('vsum:1')).toBe(false);
    expect(backend.requests).toHaveLength(2);
  });

  it('rejects users whose project was still loading', async () => {
    const loading = gate();
    // The join's load waits; the check whether the project is gone answers 404.
    backend.nextLoads.push(loading.interruption, new BackendError(404, 'status 404'));
    const joining = rooms.join('vsum:1', '1');

    expect(await rooms.remove('vsum:1')).toBe(true);
    loading.open();

    await expect(joining).rejects.toThrow(ProjectRemovedError);
    expect(docs.has('vsum:1')).toBe(false);
  });

  it('stops a running reload without writing anything back', async () => {
    rooms = createRooms({ backend, writeback: { ...TIMINGS, minRetryDelayMs: 60_000, maxRetryDelayMs: 60_000 } });
    const { doc, release } = await rooms.join('vsum:1', '1');
    rename(doc, 'Mine');
    removeInBackend();
    const reloading = rooms.reload('vsum:1');
    await vi.waitFor(() => expect(backend.loads).toHaveLength(2)); // failed, waits 60 s

    expect(await rooms.remove('vsum:1')).toBe(true);
    await reloading;
    release();
    await sleep(100);

    expect(backend.loads).toHaveLength(3); // opening, the failed reload, the check
    expect(backend.requests).toEqual([]);
  });

  it('lets the next user open a new room, e.g. after the project was restored from the trash', async () => {
    const alice = await rooms.join('vsum:1', '1');
    const epoch = alice.doc.getMap('status').get('epoch');
    removeInBackend();
    await rooms.remove('vsum:1');
    alice.release();
    backend.missing.delete('1'); // restored

    const bob = await rooms.join('vsum:1', '1');

    expect(bob.doc).not.toBe(alice.doc);
    expect(bob.doc.getMap('status').get('epoch')).not.toBe(epoch);
    expect(nameIn(bob.doc)).toBe('Car');
  });

  it('tells the joins of a dropped room, also once a new room was opened', async () => {
    const alice = await rooms.join('vsum:1', '1');
    expect(alice.dropped).toBe(false);
    removeInBackend();
    await rooms.remove('vsum:1');
    backend.missing.delete('1'); // restored

    const bob = await rooms.join('vsum:1', '1');

    expect(alice.dropped).toBe(true);
    expect(bob.dropped).toBe(false);
    alice.release();
    bob.release();
  });
});

describe('the publish status', () => {
  const RUNNING = { running: true, startedBy: 'Jane Doe', latestVersion: 3 };
  const publishOf = (doc: Doc) => doc.getMap('status').get('publish');

  it('is loaded when the room opens, so users who join during a publish see it', async () => {
    backend.publishStatuses.set('1', RUNNING);

    const { doc } = await rooms.join('vsum:1', '1');

    await vi.waitFor(() => expect(publishOf(doc)).toEqual(RUNNING));
    expect(backend.publishStatusLoads).toEqual(['1']);
  });

  it("doesn't keep the room from opening, and is tried again if the backend failed", async () => {
    backend.publishStatuses.set('1', RUNNING);
    backend.nextPublishStatusLoads.push(new BackendError(500, 'status 500'));

    const { doc } = await rooms.join('vsum:1', '1');

    expect(doc.getMap('models').size).toBe(2);
    await vi.waitFor(() => expect(publishOf(doc)).toEqual(RUNNING));
    expect(logged).toHaveBeenCalledWith(
      'Loading the publish status of vsum:1 failed, trying again in 10 ms: status 500',
    );
    expect(backend.publishStatusLoads).toEqual(['1', '1']);
  });

  it("isn't tried again after an answer that would come again", async () => {
    backend.nextPublishStatusLoads.push(new BackendError(404, 'status 404'));

    const { doc } = await rooms.join('vsum:1', '1');

    await vi.waitFor(() =>
      expect(logged).toHaveBeenCalledWith('Loading the publish status of vsum:1 failed: status 404'),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(backend.publishStatusLoads).toEqual(['1']);
    expect(publishOf(doc)).toBeUndefined();
  });

  it('is no longer tried again once the room is dropped', async () => {
    for (let i = 0; i < 20; i += 1) {
      backend.nextPublishStatusLoads.push(new BackendError(503, 'status 503'));
    }
    const room = await rooms.join('vsum:1', '1');
    await vi.waitFor(() => expect(backend.publishStatusLoads.length).toBeGreaterThanOrEqual(2));

    room.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    const loads = backend.publishStatusLoads.length;
    await new Promise((resolve) => setTimeout(resolve, 150));

    expect(backend.publishStatusLoads).toHaveLength(loads);
  });

  it("isn't shown as running in a room opened again from a kept document until it is loaded", async () => {
    backend.publishStatuses.set('1', RUNNING);
    const first = await rooms.join('vsum:1', '1');
    await vi.waitFor(() => expect(publishOf(first.doc)).toEqual(RUNNING));
    first.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    const finished = { running: false, startedBy: null, latestVersion: 4 };
    backend.publishStatuses.set('1', finished);
    const loading = gate();
    backend.nextPublishStatusLoads.push(loading.interruption);

    const second = await rooms.join('vsum:1', '1');

    expect(second.doc.getMap('status').get('epoch')).toBe(first.doc.getMap('status').get('epoch'));
    expect(publishOf(second.doc)).toBeUndefined();
    loading.open();
    await vi.waitFor(() => expect(publishOf(second.doc)).toEqual(finished));
  });

  it('is loaded again when asked, without starting a writeback', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    await vi.waitFor(() => expect(backend.publishStatusLoads).toHaveLength(1));
    backend.publishStatuses.set('1', RUNNING);

    await rooms.refreshPublishStatus('vsum:1');

    expect(publishOf(doc)).toEqual(RUNNING);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(backend.requests).toEqual([]);
  });

  it("isn't loaded for a project nobody has open", async () => {
    await rooms.refreshPublishStatus('vsum:9');

    expect(backend.publishStatusLoads).toEqual([]);
  });

  it('is loaded after the room, if asked while the room is still loading', async () => {
    const loading = gate();
    backend.nextLoads.push(loading.interruption);
    backend.publishStatuses.set('1', RUNNING);
    const join = rooms.join('vsum:1', '1');
    let refreshed = false;
    const refresh = rooms.refreshPublishStatus('vsum:1').then(() => (refreshed = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(refreshed).toBe(false);

    loading.open();
    const { doc } = await join;
    await refresh;

    expect(publishOf(doc)).toEqual(RUNNING);
  });

  it("isn't loaded for a room whose project could not be loaded", async () => {
    const loading = gate();
    backend.nextLoads.push(loading.interruption);
    const join = rooms.join('vsum:1', '1');
    const refresh = rooms.refreshPublishStatus('vsum:1');
    backend.missing.add('1');

    loading.open();

    await expect(join).rejects.toBeInstanceOf(BackendError);
    await refresh;
    expect(backend.publishStatusLoads).toEqual([]);
  });

  it('keeps the newer status when the answer to an earlier load arrives later', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    await vi.waitFor(() => expect(backend.publishStatusLoads).toHaveLength(1));
    backend.publishStatuses.set('1', RUNNING);
    const slow = gate();
    backend.nextPublishStatusLoads.push(slow.interruption);
    const earlier = rooms.refreshPublishStatus('vsum:1');
    // Asked after awaiting the room, so it must have read RUNNING before the publish ends.
    await vi.waitFor(() => expect(backend.publishStatusLoads).toHaveLength(2));
    const finished = { running: false, startedBy: null, latestVersion: 4 };
    backend.publishStatuses.set('1', finished);

    await rooms.refreshPublishStatus('vsum:1');
    slow.open();
    await earlier;

    expect(publishOf(doc)).toEqual(finished);
  });

  it('fails if it could not be loaded', async () => {
    await rooms.join('vsum:1', '1');
    await vi.waitFor(() => expect(backend.publishStatusLoads).toHaveLength(1));
    backend.nextPublishStatusLoads.push(new BackendError(503, 'status 503'));

    await expect(rooms.refreshPublishStatus('vsum:1')).rejects.toBeInstanceOf(BackendError);
  });
});

describe('the rule sets', () => {
  const revisionOf = (doc: Doc) => doc.getMap('status').get('ruleSetsRevision');

  it('are marked as changed in an open room, once per change, without loading or writing back', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    const loads = backend.loads.length;

    await rooms.markRuleSetsChanged('vsum:1');
    await rooms.markRuleSetsChanged('vsum:1');

    expect(revisionOf(doc)).toBe(2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(backend.loads).toHaveLength(loads);
    expect(backend.requests).toEqual([]);
  });

  it("aren't marked for a project nobody has open", async () => {
    await rooms.markRuleSetsChanged('vsum:9');

    expect(docs.has('vsum:9')).toBe(false);
    expect(backend.loads).toEqual([]);
  });

  it('are marked after the room, if the change is announced while it is still loading', async () => {
    const loading = gate();
    backend.nextLoads.push(loading.interruption);
    const join = rooms.join('vsum:1', '1');
    let marked = false;
    const mark = rooms.markRuleSetsChanged('vsum:1').then(() => (marked = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(marked).toBe(false);

    loading.open();
    const { doc } = await join;
    await mark;

    expect(revisionOf(doc)).toBe(1);
  });

  it("aren't marked for a room whose project could not be loaded", async () => {
    const loading = gate();
    backend.nextLoads.push(loading.interruption);
    const join = rooms.join('vsum:1', '1');
    const mark = rooms.markRuleSetsChanged('vsum:1');
    backend.missing.add('1');

    loading.open();

    await expect(join).rejects.toBeInstanceOf(BackendError);
    await expect(mark).resolves.toBeUndefined();
  });

  it('keep counting in a room opened again from a kept document', async () => {
    const first = await rooms.join('vsum:1', '1');
    await rooms.markRuleSetsChanged('vsum:1');
    first.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    const second = await rooms.join('vsum:1', '1');
    expect(revisionOf(second.doc)).toBe(1);
    await rooms.markRuleSetsChanged('vsum:1');

    expect(revisionOf(second.doc)).toBe(2);
  });
});

describe('metamodel contents', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  /** An ecore file whose package has a class of each of these names. */
  const ecoreWith = (...classes: string[]) =>
    '<ecore:EPackage xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
    'xmlns:ecore="http://www.eclipse.org/emf/2002/Ecore" name="cars" nsURI="urn:cars" nsPrefix="cars">' +
    classes.map((name) => `<eClassifiers xsi:type="ecore:EClass" name="${name}"/>`).join('') +
    '</ecore:EPackage>';
  const classNames = (doc: Doc, key = '1') => {
    const classifiers = doc.getMap('classifiers').get(key) as YMap<YMap<unknown>> | undefined;
    return classifiers && [...classifiers.values()].map((classifier) => classifier.get('name'));
  };
  const classId = (doc: Doc, name: string, key = '1') => {
    const classifiers = doc.getMap('classifiers').get(key) as YMap<YMap<unknown>>;
    return [...classifiers.entries()].find(([, classifier]) => classifier.get('name') === name)?.[0] as string;
  };
  const umlLayout = (doc: Doc, key = '1') => (doc.getMap('umlLayout').get(key) as YMap<unknown>).toJSON();
  const model = (doc: Doc, key: string) => doc.getMap('models').get(key) as YMap<unknown>;
  const stored = () => backend.projects.get('1')!;
  const setStoredEcore = (sourceId: number, ecore: string) => {
    stored().metaModels.find((candidate) => candidate.sourceId === sourceId)!.ecore = ecore;
  };
  const unavailable = () => new BackendError(503, 'The backend answered GET with status 503');
  /** Lets an ecore load through, to interrupt only the ones after it. */
  const pass = { gate: Promise.resolve() };

  beforeEach(() => {
    backend.add('1', {
      metaModels: [
        { id: 101, sourceId: 1, name: 'Car', ecore: ecoreWith('Car', 'Wheel') },
        { id: 102, sourceId: 2, name: 'Brake' },
      ],
      removedMetaModels: [{ id: 103, sourceId: 3, name: 'Seat' }],
      layout: { metaModels: {}, reactions: {}, umlLayout: { '1': { Wheel: { x: 5, y: 6 } } } },
    });
  });

  it('loads the contents of the metamodels with the project, with the stored class positions', async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    expect(classNames(doc)).toEqual(['Car', 'Wheel']);
    expect((doc.getMap('package').get('2') as YMap<unknown>).get('name')).toBe('Brake');
    expect(umlLayout(doc)).toEqual({ [classId(doc, 'Wheel')]: { x: 5, y: 6 } });
    // Not of a removed metamodel: its ecore is loaded when it is restored.
    expect(doc.getMap('package').has('3')).toBe(false);
    expect(backend.ecoreLoads).toEqual(['1/1', '1/2']);
    await sleep(100);
    expect(backend.requests).toEqual([]); // the server's own change
  });

  it('opens the room without the contents the backend failed to give, and loads them later', async () => {
    // Fails when the room opens, and when it is asked again right afterwards.
    backend.nextEcoreLoads.push(unavailable(), pass, unavailable());

    const { doc } = await rooms.join('vsum:1', '1');

    expect(doc.getMap('package').has('1')).toBe(false);
    expect(classNames(doc, '2')).toEqual([]);
    await vi.waitFor(() => expect(classNames(doc)).toEqual(['Car', 'Wheel']));
    expect(logged).toHaveBeenCalledWith(expect.stringContaining('Loading the ecore of metamodel 1 of vsum:1 failed, trying again later'));
  });

  it('does not ask again for an ecore the backend refused, until the project is reloaded', async () => {
    backend.nextEcoreLoads.push(new BackendError(404, 'The backend answered GET with status 404'));
    const { doc } = await rooms.join('vsum:1', '1');
    rename(doc, 'Vehicle'); // a writeback looks for missing contents too
    await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
    await sleep(100);

    expect(doc.getMap('package').has('1')).toBe(false);
    expect(backend.ecoreLoads).toEqual(['1/1', '1/2']);

    await rooms.reload('vsum:1');

    expect(classNames(doc)).toEqual(['Car', 'Wheel']);
  });

  it('replaces the contents of a metamodel whose ecore the backend changed, on reload, keeping positions by class name', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    edit(doc, () => (doc.getMap('umlLayout').get('1') as YMap<unknown>).set(classId(doc, 'Car'), { x: 1, y: 2 }));
    const wheel = classId(doc, 'Wheel');
    setStoredEcore(1, ecoreWith('Car', 'Wheel', 'Seat'));

    await rooms.reload('vsum:1');

    expect(classNames(doc)).toEqual(['Car', 'Wheel', 'Seat']);
    expect(classId(doc, 'Wheel')).not.toBe(wheel); // every read gives new IDs
    expect(umlLayout(doc)).toEqual({
      [classId(doc, 'Car')]: { x: 1, y: 2 },
      [classId(doc, 'Wheel')]: { x: 5, y: 6 },
    });
  });

  it('keeps the contents, and what clients changed in them, of a metamodel whose ecore did not change', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    const car = (doc.getMap('classifiers').get('1') as YMap<YMap<unknown>>).get(classId(doc, 'Car'))!;
    edit(doc, () => car.set('name', 'Auto'));
    stored().metaModels[1].name = 'Brakes';

    await rooms.reload('vsum:1');

    expect(model(doc, '2').get('name')).toBe('Brakes');
    expect(classNames(doc)).toEqual(['Auto', 'Wheel']);
  });

  it('removes the contents of a metamodel the backend no longer has, on reload', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    stored().metaModels.splice(1, 1);

    await rooms.reload('vsum:1');

    expect(doc.getMap('models').has('2')).toBe(false);
    expect(doc.getMap('package').has('2')).toBe(false);
    expect(doc.getMap('classifiers').has('2')).toBe(false);
    expect(doc.getMap('umlLayout').has('2')).toBe(false);
  });

  it('loads the contents of a metamodel a client added, once the backend made its copy', async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    edit(doc, () =>
      doc.getMap('models').set('4', new Y.Map<unknown>(Object.entries({ name: 'Mirror', softDeleted: false, softDeletedVia: null }))),
    );

    await vi.waitFor(() => expect((doc.getMap('package').get('4') as YMap<unknown> | undefined)?.get('name')).toBe('Mirror'));
  });

  it('loads the contents of a metamodel a client restored', async () => {
    const { doc } = await rooms.join('vsum:1', '1');

    edit(doc, () => model(doc, '3').set('softDeleted', false));

    await vi.waitFor(() => expect((doc.getMap('package').get('3') as YMap<unknown> | undefined)?.get('name')).toBe('Seat'));
  });

  it('keeps the contents of a soft-deleted metamodel, and removes them once it is deleted for good', async () => {
    const { doc } = await rooms.join('vsum:1', '1');
    edit(doc, () => model(doc, '2').set('softDeleted', true));
    await vi.waitFor(() => expect(stored().removedMetaModels.map((removed) => removed.sourceId)).toContain(2));

    expect(classNames(doc, '2')).toEqual([]);

    edit(doc, () => model(doc, '2').set('permanentlyDeleted', true));

    await vi.waitFor(() => expect(doc.getMap('models').has('2')).toBe(false));
    expect(doc.getMap('package').has('2')).toBe(false);
  });

  it('replaces the contents in a kept document if the backend changed the ecore while the room was dropped', async () => {
    const first = await rooms.join('vsum:1', '1');
    first.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));
    setStoredEcore(1, ecoreWith('Truck'));

    const { doc } = await rooms.join('vsum:1', '1');

    expect(classNames(doc)).toEqual(['Truck']);
  });

  it('keeps the contents of a kept document if the ecore did not change while the room was dropped', async () => {
    const first = await rooms.join('vsum:1', '1');
    const car = classId(first.doc, 'Car');
    first.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    const { doc } = await rooms.join('vsum:1', '1');

    expect(classId(doc, 'Car')).toBe(car);
  });

  it('asks again for a refused ecore once the metamodel was deleted and restored', async () => {
    backend.nextEcoreLoads.push(new BackendError(404, 'The backend answered GET with status 404'));
    const { doc } = await rooms.join('vsum:1', '1');
    edit(doc, () => model(doc, '1').set('softDeleted', true));
    await vi.waitFor(() => expect(stored().removedMetaModels.map((removed) => removed.sourceId)).toContain(1));

    edit(doc, () => model(doc, '1').set('softDeleted', false));

    await vi.waitFor(() => expect(classNames(doc)).toEqual(['Car', 'Wheel']));
  });

  it('stops loading contents when the room is dropped meanwhile', async () => {
    const answer = gate();
    backend.nextEcoreLoads.push(unavailable(), pass, answer.interruption);
    const joined = await rooms.join('vsum:1', '1');
    await vi.waitFor(() => expect(backend.ecoreLoads).toHaveLength(3));
    joined.release();
    await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

    answer.open();
    await sleep(50);

    expect(backend.ecoreLoads).toHaveLength(3);
  });

  it('drops contents loaded before a reload brought newer ones', async () => {
    // The retry of the failed load is answered with the ecore it had when it was asked, but only
    // after the reload.
    const retry = gate();
    backend.nextEcoreLoads.push(unavailable(), pass, retry.interruption);
    const { doc } = await rooms.join('vsum:1', '1');
    await vi.waitFor(() => expect(backend.ecoreLoads).toHaveLength(3));
    setStoredEcore(1, ecoreWith('Truck'));
    await rooms.reload('vsum:1');
    expect(classNames(doc)).toEqual(['Truck']);

    retry.open();
    await sleep(100);

    expect(classNames(doc)).toEqual(['Truck']);
  });

  describe('saving them', () => {
    const packageOf = (doc: Doc, key: string) => doc.getMap('package').get(key) as YMap<unknown>;
    const renamePackage = (doc: Doc, key: string, name: string) => packageOf(doc, key).set('name', name);
    const savedKeys = () => backend.ecoreSaves.map((save) => save.metaModelId);

    it('saves nothing for metamodels nobody changed', async () => {
      const { doc } = await rooms.join('vsum:1', '1');
      rename(doc, 'Vehicle');
      await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
      await sleep(100);

      expect(backend.ecoreSaves).toEqual([]);
    });

    it('saves an edited metamodel after the sync request, once', async () => {
      const calls: string[] = [];
      const sync = backend.syncChanges.bind(backend);
      backend.syncChanges = async (projectId, changes) => {
        calls.push('sync');
        await sync(projectId, changes);
      };
      const save = backend.saveMetaModelEcore.bind(backend);
      backend.saveMetaModelEcore = async (projectId, metaModelId, ecore) => {
        calls.push(`save ${metaModelId}`);
        await save(projectId, metaModelId, ecore);
      };
      const { doc } = await rooms.join('vsum:1', '1');

      edit(doc, () => renamePackage(doc, '1', 'vehicles'));
      await vi.waitFor(() => expect(stored().metaModels[0]?.ecore).toContain('name="vehicles"'));
      rename(doc, 'Vehicle');
      await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
      await sleep(100);

      expect(calls).toEqual(['sync', 'save 1', 'sync']);
      expect(stored().metaModels[0]?.ecore).toContain('name="Wheel"');
    });

    it('keeps the class IDs when the project is reloaded after its own save', async () => {
      const { doc } = await rooms.join('vsum:1', '1');
      const car = classId(doc, 'Car');
      edit(doc, () => renamePackage(doc, '1', 'vehicles'));
      await vi.waitFor(() => expect(savedKeys()).toEqual(['1']));

      await rooms.reload('vsum:1');

      expect(classId(doc, 'Car')).toBe(car);
    });

    it('does not save a deleted metamodel', async () => {
      const { doc } = await rooms.join('vsum:1', '1');
      edit(doc, () => {
        model(doc, '1').set('softDeleted', true);
        renamePackage(doc, '1', 'vehicles');
      });
      await vi.waitFor(() => expect(stored().removedMetaModels.map((removed) => removed.sourceId)).toContain(1));
      await sleep(100);

      expect(backend.ecoreSaves).toEqual([]);
    });

    it('does not save a metamodel that is read-only', async () => {
      const { doc } = await rooms.join('vsum:1', '1');
      doc.transact(() => packageOf(doc, '2').set('editable', false), SERVER_ORIGIN);
      edit(doc, () => renamePackage(doc, '2', 'brakes'));
      rename(doc, 'Vehicle');
      await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
      await sleep(100);

      expect(backend.ecoreSaves).toEqual([]);
    });

    it('saves the other metamodels when one fails, and tries the failed one again', async () => {
      backend.nextEcoreSaves.push(unavailable());
      const { doc } = await rooms.join('vsum:1', '1');

      edit(doc, () => {
        renamePackage(doc, '1', 'vehicles');
        renamePackage(doc, '2', 'brakes');
      });
      await vi.waitFor(() => expect(savedKeys()).toEqual(['1', '2', '1']));
      await vi.waitFor(() => expect(writebackError(doc)).toBeNull());

      expect(logged).toHaveBeenCalledWith(expect.stringContaining('Writing back vsum:1 failed, trying again'));
      expect(stored().metaModels.map((stored) => stored.ecore)).toEqual([
        expect.stringContaining('name="vehicles"'),
        expect.stringContaining('name="brakes"'),
      ]);
    });

    it('does not send a rejected ecore again before the next change', async () => {
      backend.nextEcoreSaves.push(new BackendError(400, 'The backend answered PUT with status 400'));
      const { doc } = await rooms.join('vsum:1', '1');

      edit(doc, () => renamePackage(doc, '1', 'vehicles'));
      await vi.waitFor(() => expect(writebackError(doc)).toEqual(expect.stringContaining('could not be saved')));
      await sleep(100);
      expect(savedKeys()).toEqual(['1']);

      edit(doc, () => renamePackage(doc, '1', 'cars'));
      await vi.waitFor(() => expect(writebackError(doc)).toBeNull());
      expect(stored().metaModels[0]?.ecore).toContain('name="cars"');
    });

    it('stores the class positions by name', async () => {
      const { doc } = await rooms.join('vsum:1', '1');

      edit(doc, () => (doc.getMap('umlLayout').get('1') as YMap<unknown>).set(classId(doc, 'Car'), { x: 1, y: 2 }));

      await vi.waitFor(() =>
        expect(stored().layout).toMatchObject({ umlLayout: { '1': { Car: { x: 1, y: 2 }, Wheel: { x: 5, y: 6 } } } }),
      );
      expect(backend.ecoreSaves).toEqual([]);
    });

    it('saves contents edited right before a reload whose ecore did not change', async () => {
      const { doc } = await rooms.join('vsum:1', '1');

      edit(doc, () => {
        renamePackage(doc, '1', 'vehicles');
        (doc.getMap('umlLayout').get('1') as YMap<unknown>).set(classId(doc, 'Car'), { x: 1, y: 2 });
      });
      await rooms.reload('vsum:1');

      await vi.waitFor(() => expect(stored().metaModels[0]?.ecore).toContain('name="vehicles"'));
      await vi.waitFor(() => expect(stored().layout).toMatchObject({ umlLayout: { '1': { Car: { x: 1, y: 2 } } } }));
    });

    it('stores class positions moved right before a reload', async () => {
      const { doc } = await rooms.join('vsum:1', '1');

      edit(doc, () => (doc.getMap('umlLayout').get('1') as YMap<unknown>).set(classId(doc, 'Car'), { x: 1, y: 2 }));
      await rooms.reload('vsum:1');

      await vi.waitFor(() => expect(stored().layout).toMatchObject({ umlLayout: { '1': { Car: { x: 1, y: 2 } } } }));
    });

    it('does not overwrite an ecore the backend changed while a reload is pending', async () => {
      const { doc } = await rooms.join('vsum:1', '1');
      const sync = gate();
      backend.nextSyncs.push(sync.interruption);
      edit(doc, () => renamePackage(doc, '1', 'vehicles'));
      await vi.waitFor(() => expect(backend.requests).toHaveLength(1));

      setStoredEcore(1, ecoreWith('Car', 'Wheel', 'Seat'));
      const reload = rooms.reload('vsum:1');
      sync.open();
      await reload;
      await sleep(100);

      expect(backend.ecoreSaves).toEqual([]);
      expect(classNames(doc)).toEqual(['Car', 'Wheel', 'Seat']);
    });

    it('does not save a metamodel whose contents are still to be checked, and saves it after the check', async () => {
      const { doc } = await rooms.join('vsum:1', '1');
      const check = gate();
      // The reload fails to load metamodel 1; the check afterwards waits.
      backend.nextEcoreLoads.push(unavailable(), pass, check.interruption);
      await rooms.reload('vsum:1');
      await vi.waitFor(() => expect(backend.ecoreLoads).toHaveLength(5));

      edit(doc, () => renamePackage(doc, '1', 'vehicles'));
      await vi.waitFor(() => expect(backend.requests).toHaveLength(1));
      await sleep(50);
      expect(backend.ecoreSaves).toEqual([]);

      check.open();
      await vi.waitFor(() => expect(stored().metaModels[0]?.ecore).toContain('name="vehicles"'));
    });

    it('does not overwrite the ecore of a metamodel whose check finds that the backend changed it', async () => {
      const { doc } = await rooms.join('vsum:1', '1');
      const check = gate();
      setStoredEcore(1, ecoreWith('Car', 'Wheel', 'Seat'));
      backend.nextEcoreLoads.push(unavailable(), pass, check.interruption);
      await rooms.reload('vsum:1');
      await vi.waitFor(() => expect(backend.ecoreLoads).toHaveLength(5));

      edit(doc, () => renamePackage(doc, '1', 'vehicles'));
      await vi.waitFor(() => expect(backend.requests).toHaveLength(1));
      check.open();
      await vi.waitFor(() => expect(classNames(doc)).toEqual(['Car', 'Wheel', 'Seat']));
      await sleep(100);

      expect(backend.ecoreSaves).toEqual([]);
      expect(stored().metaModels[0]?.ecore).toContain('name="Seat"');
    });

    it('does not save again what it saved before the room was dropped', async () => {
      const alice = await rooms.join('vsum:1', '1');
      edit(alice.doc, () => renamePackage(alice.doc, '1', 'vehicles'));
      await vi.waitFor(() => expect(savedKeys()).toEqual(['1']));
      alice.release();
      await vi.waitFor(() => expect(docs.has('vsum:1')).toBe(false));

      const bob = await rooms.join('vsum:1', '1');
      rename(bob.doc, 'Vehicle');
      await vi.waitFor(() => expect(storedName()).toBe('Vehicle'));
      await sleep(100);

      expect(savedKeys()).toEqual(['1']);
    });
  });
});
