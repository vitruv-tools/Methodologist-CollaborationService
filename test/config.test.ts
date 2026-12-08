import { describe, expect, it } from 'vitest';
import {
  DEFAULT_BACKEND_URL,
  DEFAULT_KEYCLOAK_CLIENT_ID,
  DEFAULT_KEYCLOAK_REALM,
  DEFAULT_PORT,
  loadConfig,
} from '../src/config.js';

/** The variables without a default. */
const REQUIRED = { KEYCLOAK_URL: 'http://localhost:7668', KEYCLOAK_CLIENT_SECRET: 'secret' };

/** Loads the configuration from the required variables plus `env`. */
function load(env: NodeJS.ProcessEnv = {}) {
  return loadConfig({ ...REQUIRED, ...env });
}

describe('loadConfig', () => {
  it('uses the default port when PORT is not set', () => {
    expect(load().port).toBe(DEFAULT_PORT);
  });

  it('uses the default port when PORT is empty', () => {
    expect(load({ PORT: ' ' }).port).toBe(DEFAULT_PORT);
  });

  it('reads PORT', () => {
    expect(load({ PORT: '8080' }).port).toBe(8080);
  });

  it.each(['abc', '-1', '65536', '12.5'])('rejects PORT=%s', (value) => {
    expect(() => load({ PORT: value })).toThrow('PORT must be an integer between 0 and 65535');
  });

  it('uses the default backend URL when BACKEND_URL is not set or empty', () => {
    expect(load().backendUrl).toBe(DEFAULT_BACKEND_URL);
    expect(load({ BACKEND_URL: ' ' }).backendUrl).toBe(DEFAULT_BACKEND_URL);
  });

  it('reads BACKEND_URL without trailing slashes', () => {
    expect(load({ BACKEND_URL: 'https://backend.example/' }).backendUrl).toBe(
      'https://backend.example',
    );
    expect(load({ BACKEND_URL: ' https://backend.example/api/// ' }).backendUrl).toBe(
      'https://backend.example/api',
    );
  });

  it('checks a BACKEND_URL with many slashes in linear time', () => {
    // A backtracking pattern like /\/+$/ needs seconds for this; the check takes milliseconds.
    const value = `http://backend.example${'/'.repeat(100_000)}x`;
    const started = performance.now();

    expect(load({ BACKEND_URL: value }).backendUrl).toBe(value);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it.each(['backend', 'ftp://backend.example', 'localhost:9811'])(
    'rejects BACKEND_URL=%s',
    (value) => {
      expect(() => load({ BACKEND_URL: value })).toThrow(
        'BACKEND_URL must be an http or https URL',
      );
    },
  );
});

describe('loadConfig for Keycloak', () => {
  it('names all missing required variables', () => {
    expect(() => loadConfig({})).toThrow(
      'Missing required environment variables: KEYCLOAK_URL, KEYCLOAK_CLIENT_SECRET',
    );
  });

  it('treats an empty variable as missing', () => {
    expect(() => load({ KEYCLOAK_CLIENT_SECRET: ' ' })).toThrow(
      'Missing required environment variables: KEYCLOAK_CLIENT_SECRET',
    );
  });

  it('uses the default realm and client ID', () => {
    expect(load().keycloak).toEqual({
      url: 'http://localhost:7668',
      realm: DEFAULT_KEYCLOAK_REALM,
      clientId: DEFAULT_KEYCLOAK_CLIENT_ID,
      clientSecret: 'secret',
    });
  });

  it('reads all Keycloak variables', () => {
    const config = load({
      KEYCLOAK_URL: 'https://keycloak.example/',
      KEYCLOAK_REALM: 'other-realm',
      KEYCLOAK_CLIENT_ID: 'other-client',
      KEYCLOAK_CLIENT_SECRET: ' other-secret ',
    });

    expect(config.keycloak).toEqual({
      url: 'https://keycloak.example',
      realm: 'other-realm',
      clientId: 'other-client',
      clientSecret: 'other-secret',
    });
  });

  it('has no issuer when KEYCLOAK_ISSUER is not set or empty', () => {
    expect(load().keycloak.issuer).toBeUndefined();
    expect(load({ KEYCLOAK_ISSUER: ' ' }).keycloak.issuer).toBeUndefined();
  });

  it('reads KEYCLOAK_ISSUER trimmed and without trailing slashes', () => {
    const config = load({ KEYCLOAK_ISSUER: ' https://public.example/auth/realms/methodologist// ' });

    expect(config.keycloak.issuer).toBe('https://public.example/auth/realms/methodologist');
    expect(config.keycloak.url).toBe('http://localhost:7668');
  });

  it.each(['methodologist', 'ftp://public.example/realms/methodologist'])(
    'rejects KEYCLOAK_ISSUER=%s',
    (value) => {
      expect(() => load({ KEYCLOAK_ISSUER: value })).toThrow(
        'KEYCLOAK_ISSUER must be an http or https URL',
      );
    },
  );

  it('rejects an invalid KEYCLOAK_URL without naming the secret', () => {
    expect(() => load({ KEYCLOAK_URL: 'keycloak' })).toThrow(
      new Error('KEYCLOAK_URL must be an http or https URL, but is "keycloak"'),
    );
  });
});
