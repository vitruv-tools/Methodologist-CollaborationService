import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BackendError,
  createBackendClient,
  type BackendClient,
  type SyncChanges,
} from '../src/backend.js';
import { createServiceToken, ServiceTokenError } from '../src/serviceToken.js';
import { CLIENT_ID, CLIENT_SECRET, REALM, startFakeKeycloak, type FakeKeycloak } from './fakeKeycloak.js';
import {
  bearerToken,
  startFakeServer,
  type FakeAnswer,
  type FakeRequest,
  type FakeServer,
} from './fakeServer.js';

const PROJECT = { id: 12, name: 'Project', metaModels: [], metaModelsRelation: [], views: [] };
const NO_CHANGES: SyncChanges = {
  metaModelIds: [],
  metaModelNames: {},
  metaModelRelationRequests: [],
  viewRequests: [],
};

let keycloak: FakeKeycloak;
let backend: FakeServer;
/** Tokens the fake backend accepts. */
let accepted: Set<string>;
/** Answer of the fake backend to requests with an accepted token. */
let answer: (request: FakeRequest) => FakeAnswer;
let client: BackendClient;

beforeEach(async () => {
  keycloak = await startFakeKeycloak();
  accepted = new Set(['token-1']);
  answer = (request) =>
    request.method === 'GET'
      ? { status: 200, body: { data: PROJECT, message: null } }
      : { status: 200, body: { message: 'updated' } };
  backend = await startFakeServer((request) =>
    accepted.has(bearerToken(request) ?? '') ? answer(request) : { status: 401 },
  );
  client = createBackendClient({
    backendUrl: backend.url,
    serviceToken: createServiceToken({
      url: keycloak.url,
      realm: REALM,
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      timeoutMs: 300,
    }),
    timeoutMs: 300,
  });
});

afterEach(async () => {
  await backend.close();
  await keycloak.close();
  vi.restoreAllMocks();
});

/** Resolves with the error `promise` is rejected with. */
async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('The promise was not rejected');
}

describe('internal endpoints', () => {
  it('loads a project with the service token', async () => {
    expect(await client.getProject('12')).toEqual(PROJECT);

    expect(backend.requests).toMatchObject([
      { method: 'GET', path: '/api/internal/v1/vsums/12/details', authorization: 'Bearer token-1' },
    ]);
  });

  it('writes changes back with the service token', async () => {
    const changes = { ...NO_CHANGES, metaModelIds: [1, 2], layout: { nodes: {} } };

    await client.syncChanges('12', changes);

    expect(backend.requests).toMatchObject([
      {
        method: 'PUT',
        path: '/api/internal/v1/vsums/12/sync-changes',
        authorization: 'Bearer token-1',
        contentType: 'application/json',
      },
    ]);
    expect(JSON.parse(backend.requests[0].body)).toEqual(changes);
  });

  it('reuses the token for further requests', async () => {
    await client.getProject('12');
    await client.syncChanges('12', NO_CHANGES);

    expect(keycloak.requests).toHaveLength(1);
    expect(backend.requests.map((request) => request.authorization)).toEqual([
      'Bearer token-1',
      'Bearer token-1',
    ]);
  });
});

describe('members', () => {
  const MEMBERS = [
    { userId: 7, role: 'OWNER' },
    { userId: 9, role: 'MEMBER' },
    { userId: 12, role: 'VIEWER' },
  ];

  beforeEach(() => {
    answer = () => ({ status: 200, body: { data: MEMBERS, message: null } });
  });

  it('are loaded with the service token, with the user IDs as strings', async () => {
    const members = await client.getMembers('7');

    expect(members).toEqual(new Map([['7', 'OWNER'], ['9', 'MEMBER'], ['12', 'VIEWER']]));
    expect(backend.requests).toMatchObject([
      { method: 'GET', path: '/api/internal/v1/vsums/7/members', authorization: 'Bearer token-1' },
    ]);
  });

  it('are an empty map for a project without active users', async () => {
    answer = () => ({ status: 200, body: { data: [], message: null } });

    expect(await client.getMembers('7')).toEqual(new Map());
  });

  it('are loaded with a new token once if the backend rejects the token', async () => {
    accepted = new Set(['token-2']);

    expect(await client.getMembers('7')).toHaveProperty('size', 3);

    expect(backend.requests.map((request) => request.authorization)).toEqual([
      'Bearer token-1',
      'Bearer token-2',
    ]);
  });

  it('fail with 404 for a project the backend does not have or has in the trash', async () => {
    answer = () => ({ status: 404 });

    const error = await failure(client.getMembers('7'));

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBe(404);
  });

  it.each([
    ['without data', { message: null }],
    ['with data that is no list', { data: { userId: 7, role: 'OWNER' } }],
    ['with null instead of a member', { data: [null] }],
    ['with an unknown role', { data: [{ userId: 7, role: 'ADMIN' }] }],
    ['without a role', { data: [{ userId: 7 }] }],
    ['with a user ID that is a string', { data: [{ userId: '7', role: 'OWNER' }] }],
    ['with a user ID that is no integer', { data: [{ userId: 7.5, role: 'OWNER' }] }],
    ['with a negative user ID', { data: [{ userId: -7, role: 'OWNER' }] }],
    ['with a user ID beyond the safe integers', { data: [{ userId: 2 ** 53, role: 'OWNER' }] }],
    ['with one invalid member among valid ones', { data: [...MEMBERS, { role: 'MEMBER' }] }],
  ])('fail, instead of being empty, if the backend answers %s', async (_case, body) => {
    answer = () => ({ status: 200, body });

    const error = await failure(client.getMembers('7'));

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBe(200);
  });
});

describe('a rejected token', () => {
  it('is renewed, and the request is retried once', async () => {
    accepted = new Set(['token-2']);

    expect(await client.getProject('12')).toEqual(PROJECT);

    expect(keycloak.requests).toHaveLength(2);
    expect(backend.requests.map((request) => request.authorization)).toEqual([
      'Bearer token-1',
      'Bearer token-2',
    ]);
  });

  it('fails with 401 if the new token is rejected too, without retrying again', async () => {
    accepted = new Set();

    const error = await failure(client.syncChanges('12', NO_CHANGES));

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBe(401);
    expect(backend.requests).toHaveLength(2);
    expect(keycloak.requests).toHaveLength(2);
  });
});

describe('failures', () => {
  it.each([400, 403, 404, 500])('passes status %i on without retrying', async (status) => {
    answer = () => ({ status });

    const error = await failure(client.getProject('12'));

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBe(status);
    expect(backend.requests).toHaveLength(1);
  });

  it("keeps the message of the backend's error answer as detail", async () => {
    answer = () => ({ status: 400, body: { error: 'Bad request', message: ' View names must be unique ' } });

    const error = (await failure(client.syncChanges('12', NO_CHANGES))) as BackendError;

    expect(error.detail).toBe('View names must be unique');
    expect(error.message).toBe('The backend answered PUT /api/internal/v1/vsums/12/sync-changes with status 400');
  });

  it('cuts a long message of an error answer off', async () => {
    answer = () => ({ status: 400, body: { message: 'x'.repeat(600) } });

    const error = (await failure(client.syncChanges('12', NO_CHANGES))) as BackendError;

    expect(error.detail).toBe(`${'x'.repeat(500)}…`);
  });

  it.each([
    ['no JSON', '<html>'],
    ['no message', { error: 'Bad request' }],
    ['a blank message', { message: '  ' }],
    ['a message that is no string', { message: 42 }],
  ])('has no detail if the error answer has %s', async (_case, body) => {
    answer = () => ({ status: 500, body });

    const error = (await failure(client.getProject('12'))) as BackendError;

    expect(error.status).toBe(500);
    expect(error.detail).toBeUndefined();
  });

  it("fails without calling the backend if the request isn't JSON", async () => {
    const changes = { ...NO_CHANGES, layout: { zoom: 1n } } as unknown as SyncChanges;

    const error = await failure(client.syncChanges('12', changes));

    expect(error).toBeInstanceOf(TypeError);
    expect(backend.requests).toHaveLength(0);
  });

  it('fails without status if the backend does not answer in time', async () => {
    answer = () => 'hang';

    const error = await failure(client.syncChanges('12', NO_CHANGES));

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBeUndefined();
    expect(error.message).toContain('The backend is not available');
  });

  it('fails if the backend answers without the project', async () => {
    answer = () => ({ status: 200, body: { data: null } });

    await expect(client.getProject('12')).rejects.toBeInstanceOf(BackendError);
  });

  it('fails without calling the backend if Keycloak gives no token', async () => {
    keycloak.answerNext({ status: 503 });

    await expect(client.getProject('12')).rejects.toBeInstanceOf(ServiceTokenError);
    expect(backend.requests).toHaveLength(0);
  });

  it('never logs or reports the secret or a token', async () => {
    const logged = [
      vi.spyOn(console, 'log'),
      vi.spyOn(console, 'info'),
      vi.spyOn(console, 'warn'),
      vi.spyOn(console, 'error'),
    ];
    accepted = new Set();

    const error = await failure(client.getProject('12'));

    for (const text of [error.message, String(error.stack)]) {
      expect(text).not.toContain(CLIENT_SECRET);
      expect(text).not.toMatch(/token-\d/);
    }
    for (const spy of logged) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});

describe('publish status', () => {
  const STATUS = { running: true, startedBy: 'Jane Doe', latestVersion: 3 };

  it('is loaded with the service token', async () => {
    answer = () => ({ status: 200, body: { data: STATUS, message: null } });

    expect(await client.getPublishStatus('7')).toEqual(STATUS);
    expect(backend.requests).toMatchObject([
      { method: 'GET', path: '/api/internal/v1/vsums/7/publish-status', authorization: 'Bearer token-1' },
    ]);
  });

  it.each([
    ['nulls', { running: false, startedBy: null, latestVersion: null }],
    ['missing fields', { running: false }],
  ])('accepts a status without publish and version (%s)', async (_case, data) => {
    answer = () => ({ status: 200, body: { data, message: null } });

    expect(await client.getPublishStatus('7')).toEqual({ running: false, startedBy: null, latestVersion: null });
  });

  it.each([
    ['no status', null],
    ['no running', { startedBy: null, latestVersion: 1 }],
    ['running as text', { running: 'true', startedBy: null, latestVersion: 1 }],
    ['startedBy as number', { running: true, startedBy: 5, latestVersion: 1 }],
    ['latestVersion as text', { running: false, startedBy: null, latestVersion: '3' }],
    ['negative latestVersion', { running: false, startedBy: null, latestVersion: -1 }],
    ['fractional latestVersion', { running: false, startedBy: null, latestVersion: 1.5 }],
  ])('rejects an answer with %s', async (_case, data) => {
    answer = () => ({ status: 200, body: { data, message: null } });

    const error = await failure(client.getPublishStatus('7'));

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBe(200);
  });

  it('passes 404 on', async () => {
    answer = () => ({ status: 404 });

    const error = await failure(client.getPublishStatus('7'));

    expect((error as BackendError).status).toBe(404);
  });
});

describe('metamodel ecore', () => {
  const ECORE = '<ecore:EPackage xmlns:ecore="http://www.eclipse.org/emf/2002/Ecore" name="cars"/>';

  it('is loaded with the service token, by library metamodel ID', async () => {
    answer = () => ({ status: 200, body: { data: { ecore: ECORE }, message: null } });

    expect(await client.getMetaModelEcore('7', '12')).toBe(ECORE);
    expect(backend.requests).toMatchObject([
      { method: 'GET', path: '/api/internal/v1/vsums/7/meta-models/12/ecore', authorization: 'Bearer token-1' },
    ]);
  });

  it('accepts an empty ecore, which then fails to be read as one', async () => {
    answer = () => ({ status: 200, body: { data: { ecore: '' }, message: null } });

    expect(await client.getMetaModelEcore('7', '12')).toBe('');
  });

  it.each([
    ['no data', null],
    ['no ecore', {}],
    ['the ecore as a number', { ecore: 5 }],
  ])('rejects an answer with %s', async (_case, data) => {
    answer = () => ({ status: 200, body: { data, message: null } });

    const error = await failure(client.getMetaModelEcore('7', '12'));

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBe(200);
  });

  it('passes 404 on', async () => {
    answer = () => ({ status: 404 });

    const error = await failure(client.getMetaModelEcore('7', '12'));

    expect((error as BackendError).status).toBe(404);
  });

  it('is saved with the service token, by library metamodel ID', async () => {
    await client.saveMetaModelEcore('7', '12', ECORE);

    expect(backend.requests).toMatchObject([
      { method: 'PUT', path: '/api/internal/v1/vsums/7/meta-models/12/ecore', authorization: 'Bearer token-1' },
    ]);
    expect(JSON.parse(backend.requests[0]?.body ?? '')).toEqual({ ecore: ECORE });
  });

  it("fails to save with the backend's status and message", async () => {
    answer = () => ({ status: 400, body: { message: 'The ecore is not valid XML' } });

    const error = await failure(client.saveMetaModelEcore('7', '12', '<broken'));

    expect(error).toBeInstanceOf(BackendError);
    expect((error as BackendError).status).toBe(400);
    expect((error as BackendError).detail).toBe('The ecore is not valid XML');
  });
});
