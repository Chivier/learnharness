# LearnHarness local bridge v1

The self-maintained macOS desktop package serves HTTP over the Unix socket
`~/Library/Application Support/LearnHarness Bridge/lh.sock` while its own
desktop server is running. Development servers and other platforms do not
start the bridge. No additional TCP listener is created.

The directory and socket belong to the current user and have modes `0700`
and `0600`. The bridge refuses symlinks and foreign owners. It leaves a
live socket alone and removes a stale socket only after a refused connection
and a matching inode check. A bridge startup failure leaves the desktop app
usable. Quitting or losing the server process closes bridge connections.

## Client contract

Send `X-LearnHarness-Bridge: 1` with every request and omit `Origin`.
Use the exact paths below without query strings. The header identifies the
protocol. Any process running as this user with access to the socket can
read the exported data and initiate an import. Imports can incur model costs.
Keep the socket private and do not proxy it onto a network.

| Method and path | Response |
| --- | --- |
| `GET /v1/status` | `{"version":1}` |
| `GET /v1/chats` | `chats` array of objects containing only `id`, `title`, `kind`, `updatedAt` and `busy` |
| `GET /v1/chats/<id>/markdown` | The native UTF-8 Markdown export. Use the ID returned by the chat list. |
| `GET /v1/graph` | Native `propositions`, `chains`, `fileSources` and `sessions` fields |
| `POST /v1/import` | Native single-file `results` array, including `ok`, `outcome` and available statistics or errors |

A status check reads no user content.

```sh
curl --unix-socket "$HOME/Library/Application Support/LearnHarness Bridge/lh.sock" \
  -H 'X-LearnHarness-Bridge: 1' http://localhost/v1/status
```

For an import, send `Content-Type: application/json` and exactly two fields.
For example, `{"path":"Notes/Examples/demo.md","data":"IyBEZW1vCg=="}`
represents a synthetic Markdown heading. Supply a relative source identifier
under `Notes/` and standard padded base64 of the file bytes, up to 25 MiB
decoded. The bridge never opens the path. It forwards the basename and bytes
as `files` and the full identifier as `paths` to the native graph importer.
Send UTF-8 `.md` without YAML front matter or a complete `.pdf`. The native
converter validates PDF contents. A leading `---` line is reserved for front
matter. Absolute paths, empty components, traversal, backslashes, colons
and control characters are rejected.

Only **HTTP success with one result whose `ok` is true and `outcome` is
`completed`** confirms success. Inspect the per-file result even on HTTP 200.
HTTP errors use a JSON object with a string `error`. The bridge permits one
active import at a time. Wait for it to finish before submitting another.
Desktop reads time out after 30 seconds and imports after 15 minutes. A
timeout or disconnect can leave the native extraction running. Check the
application before retrying to avoid duplicate work.

## Verification

Run `node --import tsx --test tests/local-bridge.test.ts` on macOS.
The suite uses temporary sockets, synthetic files and an isolated loopback
fixture. It never contacts a model provider.
