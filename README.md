# Methodologist-CollaborationService

Real-time collaboration server for the Vitruv Methodologist: syncs project edits between users with [Yjs](https://yjs.dev) over WebSockets and writes them back to the backend.

Design: [vitruv-tools/Vitruv-UI-Methodologist#635](https://github.com/vitruv-tools/Vitruv-UI-Methodologist/issues/635)

**Status:** in development. The server checks access, loads projects from the backend, writes changes back, reloads projects the backend changed, closes projects the backend removed, disconnects users who lost access and shows when a project is being published. The frontend doesn't use it yet.

## How it works

- Clients connect over WebSocket with the [y-websocket](https://github.com/yjs/y-websocket) protocol (`WebsocketProvider` in the browser).
- The URL path names the room: `ws://localhost:1234/vsum:12` joins the room `vsum:12`. Everyone in a room shares one Yjs document.
- Before a connection is accepted, the backend is asked for the user's role in the project and the user's ID (`GET /api/v1/vsums/{id}/details` with the user's token). Viewers can read but not change the document. An answer without the user's ID (`data.userId`) is refused with `4503`, since the connection could not be closed when the user loses access. Refused connections are closed with a code that tells the client why (see [Close codes](#close-codes)).
- When the first user opens a project, the server loads it from the backend (`GET /api/internal/v1/vsums/{id}/details` with its own service account) into the room's document. Connections are accepted once that's done. If loading fails, the connection is refused with `4503` and that empty document is never written back; the next connection tries loading again.
- Changes are written back automatically (`PUT /api/internal/v1/vsums/{id}/sync-changes`): 5 seconds after the last change, at the latest every 60 seconds, when the last user leaves and when the server stops. Each writeback sends the complete state; Postgres stays the source of truth. A failed writeback keeps the changes and is reported in the document's `status.writebackError`. It is retried with a growing delay if the backend failed or didn't answer; otherwise (e.g. `400`), it is tried again after the next change and when the last user leaves. An element the server can't read is reported the same way instead of being written back.
- When the backend changes a project outside the document (version restore, `LinkMetaModelsPanel`, metamodel renames and ecore saves), it calls `POST /internal/projects/{id}/reload` with the token of its service account. The server checks the token against Keycloak's public keys (issuer `KEYCLOAK_ISSUER`, by default `{KEYCLOAK_URL}/realms/{KEYCLOAK_REALM}`, realm role `methodologist-backend`) and answers `401` for a missing, invalid or expired token, `403` without the role, `400` for an invalid project ID and otherwise `202`. For an open project, it pauses the room's writeback right away, waits for a writeback that is already running, loads the project and applies only the differences to the document, so connected clients see the change without reconnecting. The backend wins: changes made in the document that weren't written back yet are dropped. If loading fails, it is retried with a growing delay, and nothing is written back until it succeeds. A project nobody has open needs nothing; a room nobody uses anymore is dropped.
- Before the backend publishes a project, it calls `POST /internal/projects/{id}/flush`, whose token is checked the same way, so the published version has the latest changes instead of missing those of the last seconds. The server writes the room's changes back right away, also if the backend rejected them before, and answers once that finished: `204` if they were written or there was nothing to write (the project has no open room, or is still loading), and `409` if writing back failed, with only the reason as body (e.g. the backend's message, which users also see in `status.writebackError`), so the backend can put it into its own message. A failed writeback is still retried as usual. If the project is being reloaded, the server waits for that first; the backend has everything then.
- When a project is moved to the trash or deleted, the backend calls `POST /internal/projects/{id}/close`, whose token is checked the same way. For an open project, the server first asks the backend whether it still has the project (`GET /api/internal/v1/vsums/{id}/details`). Only if that answers `404` does it drop the room, without writing it back (changes that weren't written back are lost), and close its connections with code `4410`. A notification that arrives late or twice, e.g. after the project was restored and opened again, leaves the room alone. The server answers `202`, or `503` if the backend couldn't be asked, so the backend sends the notification again. Reconnecting is refused with `4410` until the project is restored from the trash; then the next user loads it into a new room (a room dropped before the project was moved to the trash opens from its kept document again, see below).
- When the backend takes access to a project away from a user (removing a member or viewer), it calls `POST /internal/projects/{id}/check-access`; when a user deletes their account, it calls `POST /internal/users/{id}/check-access`. Neither has a body, and their token is checked the same way. The server asks the backend for the project's current members (`GET /api/internal/v1/vsums/{id}/members` with its service account), for the project's room or for every room the user is connected to, and compares the user of each connection with them: the connections of a user who is no longer a member are closed with code `4403`, those of an owner or member who may now only view the project with `4412`. Other users stay connected and notice nothing, also users who may now do more: that applies when they reconnect. Messages a closed connection still sends are dropped, and a client that doesn't complete the close within 5 seconds is disconnected. Connections that are still being checked or loading the project ask the backend for the user's access again; one whose user has none anymore is accepted and closed with `4403` without getting the document, and one whose project was removed meanwhile with `4410`. The server decides from the backend's current state only, so a notification that arrives late or twice (e.g. after the user was added again) is harmless. It answers `202`, or `503` if it couldn't get the members, so the backend sends the notification again. If the backend no longer has the project, the room is closed like for a close notification.
- When a publish of a project starts or ends, the backend calls `POST /internal/projects/{id}/publish-status` without a body, with its token checked the same way. For an open project, the server loads the publish status (`GET /api/internal/v1/vsums/{id}/publish-status` with its service account) into the document's `status.publish` (`{ running, startedBy, latestVersion }`), so every user sees that someone is publishing and when a new version is ready. A room also loads it when it opens, so users who join during a publish see it. It is never written back. If loading it fails when a room opens, it is tried again with a growing delay. The server answers `202`, also for a project nobody has open (without asking the backend), and `503` if it couldn't load the status, so the backend sends the notification again. If the backend no longer has the project, the room is closed like for a close notification.
- When a project's constraint rule sets change, the backend calls `POST /internal/projects/{id}/rule-sets` without a body, with its token checked the same way. The rule sets aren't in the document; for an open project, the server only counts the change in the document's `status.ruleSetsRevision` (`1`, `2`, …), and every client that sees the value change loads the rule sets again (`GET /api/v1/vsums/{id}/rule-sets`). A room that is still loading gets the count once it has loaded. The server loads nothing from the backend and answers `202`, also for a project nobody has open. The count is never written back; a new document (e.g. after a restart) starts again at `1`, so clients compare it for equality only, and they also load the rule sets again after reconnecting.
- A room is dropped once its last user left and its changes are written back; a room whose changes the backend keeps rejecting stays in memory until a user fixes them or the server stops. Documents are kept in memory only, so changes from the last seconds before a crash are lost.
- The document of a dropped room is kept for a day (at most 500 projects; the oldest is forgotten first). The next connection to the project opens the room from it again, with the same epoch. So a client that lost its connection, made changes offline and comes back after its room was dropped still merges them, and they are written back, unless its user may now only view the project (see Known limitations). If the backend changed the project meanwhile, that is applied first, like a reload, and the backend wins: elements it doesn't have, such as drafts that were never written back and deleted elements, are removed, and changes made offline to them are lost. A document is not kept if the backend's IDs for the last writeback's new elements couldn't be loaded, and not once it is a week old (its Yjs history only grows); then the next user loads the project into a new document. It is forgotten if opening the room again finds the project gone (`404`). A project moved to the trash after its room was dropped keeps it: the close notification finds no room, and after a restore the room opens from it again.
- The document's layout (metamodels, relations, views, positions, status) is described in [`src/document.ts`](src/document.ts).
- Deleting a metamodel always soft-deletes it, even when no other user is editing it at the same time ([#635](https://github.com/vitruv-tools/Vitruv-UI-Methodologist/issues/635) planned soft delete only for that case). The backend keeps it as removed, with the project's copy and the relations deleted with it; clients show it greyed out until a user restores it or deletes it for good (`permanentlyDeleted`), after which the server removes it from the document. This way deleting needs a second confirmation, developers can test soft delete without two users editing at the same moment, and deleting immediately when nobody else edits the metamodel can still be added later in the client alone.
- `GET /health` returns `200` with `{"status":"UP"}`.

## Close codes

The server closes connections with these codes. It also refuses connections with them: instead of rejecting the WebSocket handshake with an HTTP status, which browsers can't read, it accepts the connection and closes it right away, without joining the room. Codes between `4400` and `4499` make y-websocket 3 clients stop reconnecting; after `4500` and `4503` they reconnect with a growing delay. Only while the server shuts down is the handshake rejected with `503`, so that clients reconnect to the next server.

| Code | Reason | Meaning | Reconnecting | What the client should do |
|---|---|---|---|---|
| `4400` | `Bad request` | The URL is invalid, e.g. the room name. | Refused with `4400` again | Don't reconnect. |
| `4401` | `Unauthorized` | The connection has no access token, or the backend doesn't accept it (e.g. expired). Nothing of the document was sent or received. | Refused with `4401` until the token is valid | Renew the token and connect again; if that is refused too, ask the user to sign in again. |
| `4403` | `Access revoked` | The user is no longer a member of the project (removed, or account deleted). Changes not sent yet are lost. | Refused with `4403` (`No access`) | Don't reconnect; leave the project. |
| `4403` | `No access` | The user has no access to the project (refused when connecting). | Refused with `4403` again | Don't reconnect; leave the project. |
| `4409` | `Outdated document` | The client's document belongs to an earlier room of the project that is no longer kept (see `StatusFields.epoch` in [`src/document.ts`](src/document.ts)); changes it made offline are lost. | Closed with `4409` again with the old epoch | Start again with a new, empty document (no epoch), and tell the user if changes were lost. |
| `4410` | `Project removed` | The project was moved to the trash or deleted, or the backend doesn't have it (also refused when connecting). Changes not written back are lost. | Refused with `4410` until the project is restored | Don't reconnect; leave the project. |
| `4412` | `Role changed` | The user was an owner or member and may now only view the project. | Accepted, read-only | Ask the backend for the role again and connect with a new, empty document (no epoch). |
| `4500` | `Server error` | The connection was refused after an unexpected error. | May work again later | Reconnect with a growing delay (y-websocket 3 does). |
| `4503` | `Unavailable` | The backend failed or didn't answer in time, or the project could not be loaded. | May work again later | Reconnect with a growing delay (y-websocket 3 does). Changes stay in the client's document until then. |

## Requirements

- Node.js 20 (see `.nvmrc`; with nvm: `nvm use`)
- npm
- A backend whose `GET /api/v1/vsums/{id}/details` answers the user's ID (`data.userId`) and that has `GET /api/internal/v1/vsums/{id}/members`. With an older backend, every connection is refused with `4503`, so the backend must be deployed first. For the publish status, it also needs `GET /api/internal/v1/vsums/{id}/publish-status` (methodologistUI-backend#483); without it, no publish status is shown, and opening a room logs an error.
- A frontend that handles the close codes `4401` (renews the token and connects again) and `4403` (leaves the project). An older frontend treats them like any other refusal and asks the user to reload the page, also when only the token expired, so the frontend must be deployed first.

## Run locally

```bash
npm ci
export KEYCLOAK_URL=http://localhost:7668 KEYCLOAK_CLIENT_SECRET=dev-only-collaboration-service-secret
npm run dev        # starts the server with reload on changes, on port 1234
```

The server reads its settings from environment variables (see `.env.example`), e.g. `PORT=4000 npm run dev`.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `1234` | Port for HTTP and WebSocket connections |
| `BACKEND_URL` | `http://localhost:9811` | Base URL of the backend |
| `KEYCLOAK_URL` | (required) | Base URL of Keycloak, where the server gets the token of its service account and the keys that check the backend's tokens. Must be the URL the backend gets its token from (the token's issuer) unless `KEYCLOAK_ISSUER` is set, otherwise the backend's notifications get `401` |
| `KEYCLOAK_ISSUER` | `{KEYCLOAK_URL}/realms/{KEYCLOAK_REALM}` | Issuer of the backend's tokens. Set it if Keycloak has a fixed public hostname but the server reaches it at another URL, e.g. `https://<public-host>/auth/realms/methodologist`. The keys are still fetched from `KEYCLOAK_URL` |
| `KEYCLOAK_REALM` | `methodologist` | Keycloak realm |
| `KEYCLOAK_CLIENT_ID` | `collaboration-service` | Client of the service account |
| `KEYCLOAK_CLIENT_SECRET` | (required) | Secret of that client |

## Scripts

| Script | What it does |
|---|---|
| `npm run dev` | Runs `src/index.ts` with reload on changes |
| `npm run build` | Compiles TypeScript into `dist/` |
| `npm start` | Runs the compiled server (`dist/index.js`) |
| `npm test` | Runs the tests (`npm test -- --coverage` for coverage) |
| `npm run typecheck` | Type-checks sources and tests |

## Docker

```bash
docker build -t collaboration-service .
docker run -p 1234:1234 -e KEYCLOAK_URL=http://host.docker.internal:7668 \
  -e KEYCLOAK_CLIENT_SECRET=dev-only-collaboration-service-secret collaboration-service
curl http://localhost:1234/health
```

## Known limitations

- **Fine-granular mappings** are plain JSON, replaced as a whole. If a user changes a relation's mappings at the moment the server adds new IDs to them, one of the two changes is lost.
- **Changes made offline are lost after a day or a restart:** a client that comes back after its room's document is no longer kept (a day after the room was dropped, after 500 newer projects were dropped, a week after the document was created, or after the server restarted) is closed with `4409` and starts again with the backend's state; the changes it made offline are lost. Keeping the documents across restarts would need storage outside the process.
- **A writeback running when the backend changes a project** can still overwrite that change: the server waits for it before reloading, but can't take it back once it was sent. Preventing that needs the backend, e.g. a version check on `sync-changes`.
- **Changes the backend doesn't announce** are undone by the next writeback, which sends the complete state. The backend notifies only for the changes listed above (vitruv-tools/methodologistUI-backend#425).
- **Rejected changes stay in memory:** a room whose changes the backend keeps rejecting stays until a user fixes them or the server stops; then they are lost.
- **Changes sent right before losing access are kept:** changes a user sent between the backend taking access away and the server handling its notification stay in the document and are written back. That is usually well under a second, but longer while the backend retries the notification: with its default settings about 30 seconds of delays plus up to 3 seconds per attempt, and more if earlier notifications are still being retried, since it sends them one after another (see the backend's `collaboration.reload.*` settings). Until then, the user also receives the others' changes. Undoing them would need to know who made each change.
- **Users who may only view after reconnecting:** an owner or member who became a viewer while disconnected is not closed with `4412`. Reconnecting with their document is accepted read-only, the changes they made offline are dropped without notice, and their document keeps showing them until the project is opened again. This applies while the room is open and for a day after it was dropped (its document is kept).
- **Lost check-access notifications** aren't recovered: if the backend gives up sending one, the user keeps the connection until reconnecting. A periodic check of the open rooms would recover them.
- **Users disabled in Keycloak** keep their connections: the backend doesn't notice that, so it sends no notification.
- **More access applies on reconnect:** a viewer who becomes a member keeps the read-only connection until reconnecting.

## Notes

- **y-websocket version:** the server part comes from `y-websocket@2` (`y-websocket/bin/utils`). Newer releases moved it into `@y/websocket-server`, whose current version depends on the Yjs 14 beta, while the clients use Yjs 13.
- **Server code imports Yjs from `src/yjs.ts`, not from `yjs`:** y-websocket's server part is CommonJS and loads Yjs's CommonJS build, while `import 'yjs'` would load its separate ES build. The two copies don't recognize each other's types ("Unexpected content type").
- **LevelDB warnings during `npm ci`:** y-websocket has an optional LevelDB persistence that this server doesn't use. Its native module may print warnings or fail to build on some machines (e.g. Apple Silicon); that doesn't affect the server.
- **Adding dependencies:** npm 10 can crash with `Cannot read properties of null (reading 'edgesOut')` when resolving Vitest's peer dependencies. `npm ci` works; to add or update packages, use npm 11 (`npx npm@11 install <package>`).
