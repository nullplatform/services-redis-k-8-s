# worker: the Cache browser, and the service's bash entrypoint

The redis-k8s image's worker ([`../Dockerfile`](../Dockerfile) compiles it in): one process, on
[`@nullplatform/plugin`](https://www.npmjs.com/package/@nullplatform/plugin), that the controlplane agent spawns and
drives over gRPC. It lets the dashboard's Cache browser look into the Redis behind a service link, and runs the
service's bash entrypoint for every other command, as worker-bridge does.

Every operation of the Cache browser is an action of the `connect` link
([specifications](../redis-k8s/specs/links/connect/actions)):

| Action | Kind | What it does | Permission |
|---|---|---|---|
| `cache-info` | sync | Engine, version, memory in use and its maximum, eviction policy, and the number of keys: in database 0 and in the others | `service:link:read` |
| `scan-keys` | sync | Searches keys by pattern and type, a stretch of the keyspace at a time | `service:link:read` |
| `sample-keys` | sync | Measures about 1,000 keys and lists the 50 largest | `service:link:read` |
| `read-key` | sync | Reads one part of one key, its sensitive parts masked | `service:link:read` |
| `reveal-key` | sync | The same part as it is stored | `service:link:read-secrets` |
| `delete-key` | durable | Deletes one key (`UNLINK`). An approval can hold it | `service:link:write` |

The permission is the action's creator's, at the link's NRN, asked from `/authz` on every action.

Only database 0 is searched. `other_keys`, in the first three, is how many keys the other databases have, or `null` when
the cache does not say: with it, no keys in database 0 is not taken for an empty cache.

## Two pins of one image

An agent that runs both the service and the Cache browser runs this image twice:

| Pin | Settings | Runs |
|---|---|---|
| the service's | no `CACHE_BROWSER_RESOLVERS` | every service and link action, through bash. The six actions above are left alone (`CACHE_BROWSER_NOT_CONFIGURED`), without a request |
| the Cache browser's | `CACHE_BROWSER_RESOLVERS=redis-k8s` | the six actions, and nothing else (`CACHE_BROWSER_ONLY`): it never runs bash, and needs no Kubernetes permission, only the network path to the Redis instances |

Leaving out the second pin, or its `CACHE_BROWSER_RESOLVERS`, turns the Cache browser off.

To turn it on:

1. Look at the namespaces of the instances: `REDIS_K8S_NAMESPACE` of the service's pin, or `redis`, and any other that
   existing instances were created in (`resource_namespace` of each service).
2. Set `CACHE_BROWSER_NAMESPACES` to all of them **on the Cache browser's pin**. A pin does not see the settings of the
   other: with `REDIS_K8S_NAMESPACE` on the service's only, and without this, every instance answers
   `CACHE_ADDRESS_REFUSED`. With every instance in `redis` nothing has to be set.
3. Set `CACHE_BROWSER_RESOLVERS` and `CACHE_BROWSER_KEY_SECRET` on the same pin, and open one instance of each namespace.

The agent's notification channel for the second pin selects the six slugs by `specification.slug`, with
`service:action:create`, `service:action:update` and `service:action:execute`; the service's channel leaves them out.

## Settings of the Cache browser's pin

A value out of range stops the worker at startup. Every limit has a maximum: a setting only lowers what the browser
may ask a cache for.

| Variable | Default | Most | What it is |
|---|---|---|---|
| `CACHE_BROWSER_RESOLVERS` | none: off | | The services it opens. This image has `redis-k8s` (specifications `redis-k8s` and `np-redis-k8s`) |
| `CACHE_BROWSER_KEY_SECRET` | required | | 32 random bytes in base64 or hex (`openssl rand -base64 32`). Encrypts the key references. The same on every replica; changing it only makes open pages search again |
| `CACHE_BROWSER_NAMESPACES` | the one new instances go to | | The namespaces whose instances it opens, separated by commas. The default is `REDIS_K8S_NAMESPACE` when this pin has it, and otherwise `namespace` in the image's `values.yaml`. Set it when that one is set on the service's pin only, or when it changed and older instances are still in another |
| `CACHE_BROWSER_MAX_CONCURRENT` | 8 | 16 | Actions at work at the same time |
| `CACHE_BROWSER_MAX_PER_CACHE` | 2 | 4 | The same, on one cache |
| `CACHE_BROWSER_MAX_KEYS_WALKED` | 100000 | 100000 | Keys one search walks |
| `CACHE_BROWSER_DAILY_KEYS` | none | 10000000 | Keys walked per cache and UTC day, counted by each worker process |
| `CACHE_BROWSER_DAILY_BYTES` | none | 2147483648 | Bytes received per cache and UTC day, counted the same way |
| `CACHE_BROWSER_PERMISSION_READ`, `_REVEAL`, `_DELETE` | as above | | The platform action each operation asks for |
| `NP_API_KEY`, `NP_API_URL` | required, public API | | The key reads links, services **with their secret attributes** (`service:read-secrets`), and updates link actions |

A service whose provider bills by use has the two daily limits at their maximum by default; an instance inside the
cluster has none unless set.

## The users it connects with

It connects to one address only: the name that the service's scripts give the instance,
`redis-<slug>-<first 8 characters of the service's id>.<namespace>.svc.cluster.local`. The id is the one of the link's
service, and the namespace has to be one of `CACHE_BROWSER_NAMESPACES`. With any other address in the service's
attributes nothing is sent, and the action answers `CACHE_ADDRESS_REFUSED`.

The worker never uses the application's password. The service creates two Redis users with their own passwords
(`explorer_auth` and `explorer_delete_auth`, secret attributes of the service, never exported to a link):

- `cache-browser`: the commands the reads need and no other. It cannot write, run scripts or list with `KEYS`.
- `cache-browser-delete`: `TYPE` and `UNLINK`.

Redis gets each of the two passwords as its SHA-256. The password itself is in the instance's Secret and in the service's
attributes.

They need Redis 7.2 or later. A new instance has them from its creation when the tag of its image says so; any other gets
them from its **Enable Cache Browser** action, which **restarts Redis and empties the cache**. Until then every action
answers `EXPLORER_USER_MISSING`.

## What an action may cost the cache

- One connection per action, opened when it has its turn and closed at its end. 3 s to connect, 3 s per command,
  10 s in all, and 4 MB received at most (`VALUE_TOO_LARGE`). Nothing is tried again.
- A search uses `SCAN` with a `COUNT` of at most 1,000, and ends at the first of: enough keys, the end, 100,000 keys
  walked, 6 s. The answer says which (`stopped_by`) and the cursor to go on from. `KEYS` is never used.
- A value is read in parts of 50 elements, each up to 4 KB, and strings in 64 KB. The sizes are asked for first where the
  engine can say them, so a large element is not received to be cut.
- `CLIENT NO-TOUCH` on every connection: looking at a key does not change its idle time.
- Nothing runs by itself: an action is one click on the page.

A call to nullplatform has 5 s, and all the checks before a read share 8 s of its 20. When they run out nothing was asked
of the cache, and the action stays `pending`.

## What is masked

**In a value, whatever is not plainly harmless.** `read-key` shows words, numbers of up to 9 digits, decimals, dates and
times (also as epoch seconds or milliseconds, from 2020 to 2031), and what is made of them, like a path or a URL without
ids. The rest shows as `[masked]`: ids, hashes, codes, email and IP addresses, long numbers, also as the score of a
sorted set. So does

- everything in a field named like a secret, a one-time code or personal data (`password`, `api_key`, `2fa`, `code`,
  `reset`, `sms`, `email`), in JSON, hashes and streams. `country_code`, `status_code`, `promo_code`, `zip_code`,
  `product_code` and the like are not codes of that kind;
- what stands beside a value that names a secret, in JSON, in a stream's entry and in a hash of up to 50 fields:
  `name = smtp_password, value = ...`. When such a hash comes in several parts, all its values are. A value that only
  says what is being done (`type = reset`, `email verification`) hides less: the fields called `value`, `data` and the
  like, and what could be a code, in digits or in capitals. The other words and numbers of the record show;
- a whole plain text that names a credential or a code (`password`, `session`, `key`, `code`);
- a value that nothing names and that has 4 to 8 digits and no words, as a one-time code: a whole string, an element of a
  list, a set or a sorted set, a field called `value` or `data`. A counter or an id is no different, so it is masked too,
  unless the key's name says that it is a figure (`views`, `count`, `total`, `limit`, `ids`);
- the last piece of a text that was cut, which cannot be told from the start of a secret.

It takes `reveal-key` to see an id, an email or a code that is no secret at all. What still shows is a secret made only
of words, or of a few digits among other data, in a place that does not name it: a passphrase in a field called `note`, a
name of a person.

**In a key's name:**

- What follows `session`, `token`, `api-key` and the like, or a word for a one-time code or a link that signs someone in
  (`2fa`, `otp`, `ott`, `code`, `pin`, `reset`, `verify`, `confirm`, `invite`, `magic`), however short it is; an email address, a
  JWT, a URL's password. Such a key is `sensitive`: `read-key` answers its type and size, and its value only comes with
  `reveal-key`.
- In any other name, a hash, a UUID, an IP address, a number of more than 9 digits, or a part of 10 characters or more
  that mixes letters and digits; a shorter one that mixes capitals, small letters and digits as no word does (`Xy7kQ2`);
  and after `link`, `share`, `ticket`, `challenge` and the like, any that mixes letters and digits or is in capitals. Its
  value is read as any other.
- A masked part of 12 characters or more shows the first 4, and a shorter one shows none.
- A character that a page does not draw, or draws as another, is written as its bytes (`\xc2\xa0`), so that two names
  that differ look different. Letters of two alphabets that look alike are left as they are.
- A name with a masked part ends in a mark, ` #` and 8 characters made from the whole name with
  `CACHE_BROWSER_KEY_SECRET`, one per link. It tells apart two keys that show the same, and says nothing about the name.
- A pattern finds a masked part only when it holds it whole or has `*` in its place, so a search cannot guess it letter
  by letter.

A string is only read past its first 64 KB by `reveal-key`.

A key travels as `key_ref`: its name encrypted with `CACHE_BROWSER_KEY_SECRET` for that link. It opens on no other link.

## Where the answers go

The five reads are synchronous link actions
(`"annotations": { "execution": "sync", "persist_result": false, "timeout_ms": 20000 }`). The page creates the action and
executes it with a public key made for that call and what it looks for (`execution_input`). The worker checks the action
against service-api, claims it (`in_progress`), asks the cache, seals the answer to that key (X25519, HKDF-SHA256,
AES-256-GCM), closes the action and answers. The action keeps its status and, when it failed, a code; never the search,
the key or the value. `reveal-key` also keeps the masked name of the key, as a record of what was revealed.

What stops an execution before the claim leaves the action `pending`, to be executed again. `BAD_REQUEST`,
`LINK_ACCESS_DENIED`, `REVEAL_ACCESS_DENIED` and `SERVICE_NOT_SUPPORTED` would stop any other too, and end it `failed`.

`delete-key` is stored, so its parameters hold the masked name, the type and the `key_ref`. The worker checks that the
reference is of the name shown (`KEY_LABEL_MISMATCH`) and that the key still has that type (`KEY_CHANGED`), and deletes it
once. It takes the action first, with a message that has the run's id, and deletes only when it reads that message back
and no other run's is before it. When nullplatform is slow to store it, it looks for up to a minute; if it never shows,
or the action is seen cancelled meanwhile, nothing is deleted. A key that is not there any more is a success, `already_gone`.

The log has action ids, slugs, codes, and what each action cost; never a name, a search, a value or a credential.

## Approvals

`delete-key` runs as soon as it is created unless an approval holds it. To require one, create an approval action on
`service:action:create` at the NRN of the links, with a checklist whose gate item applies to deletes only:
`"applies_when": { "action_specification.slug": "delete-key" }`. Without that condition the approval also holds the five
reads, and each needs its own.

Leave the approval action without dimensions, or make sure they cover every link of a cache: all of them reach the same
keys, so a link left out deletes them without an approval.

The request shows the key's name as the page does. When part of it is masked, the approver finds which key it is by its
mark: searching for the whole name (`user:ana@example.com`) in the Cache browser, with the link of the request, shows the
same mark, or another one. A delete whose name and `key_ref` are of two keys is refused (`KEY_LABEL_MISMATCH`).

While it waits, the action is `pending_create`; approved, the worker runs it; denied, it is `cancelled`. An approved
action runs once.

## Codes

| Code | Means |
|---|---|
| `EXPLORER_USER_MISSING` | The instance has no Cache browser users: run Enable Cache Browser |
| `CACHE_ADDRESS_REFUSED` | The service's address is not the one its scripts give the instance, in a namespace of `CACHE_BROWSER_NAMESPACES`. Nothing was sent to it |
| `PLATFORM`, `PERMISSION_CHECK_FAILED` | nullplatform did not answer, or not in time |
| `CACHE_UNREACHABLE`, `CACHE_TIMEOUT` | No connection, or no answer in time |
| `CACHE_AUTH_FAILED` | Redis refused the user or its password |
| `COMMAND_NOT_ALLOWED` | The user, or the engine, does not have a command |
| `CLUSTER_NOT_SUPPORTED` | The cache is a cluster that answers with redirections |
| `KEY_NOT_FOUND`, `KEY_CHANGED`, `KEY_REF_INVALID` | The key is gone, holds another type, or its reference is not of this link |
| `VALUE_TOO_LARGE` | More than 4 MB would have been received |
| `WORKER_BUSY` | No turn within 5 s: try again |
| `DAILY_LIMIT_REACHED` | The cache's daily limit; the message says when it starts again |
| `WORKER_KEY_NOT_ALLOWED` | The worker's API key cannot read the service's secret attributes |
| `SERVICE_NOT_SUPPORTED` | The link is of a service this worker does not open |

## Work on it

Needs [bun](https://bun.sh) 1.4.2 and Docker.

```bash
bun install
bun dev/caches.ts up      # Redis (the service's image), Valkey 8 and 9, and Redis with TLS, on 15600-15603
bun run test              # needs the caches
bun run test:binary       # the compiled worker, over the agent's protocol
bun run typecheck && bun run lint
bun dev/caches.ts down
```

`dev/service.ts` starts the caches from what the service's own scripts render, so the users tested are the ones an
instance gets. The tests empty the caches they use.

The page against a local worker, with no organization involved:

```bash
bun dev/caches.ts up
bun dev/seed.ts           # sample keys
bun dev/serve.ts          # http://127.0.0.1:15610: point the page's API here; with --approvals, delete-key waits for one
curl -X POST http://127.0.0.1:15610/dev/approve/<action id>     # or /dev/deny/<action id>
```

One read from the terminal, sealed and opened: `bun dev/run.ts read-key user:1`. Add
`CACHE_BROWSER_DEV_WORKER=dist/worker` to either to use the compiled worker (`bun run build`).

The local caches are on `127.0.0.1`, which is no instance's address. `dev/serve.ts` and the tests allow it with
`CACHE_BROWSER_DEV_ADDRESS=127.0.0.1:<port>`, a setting for development that takes no other host.

`dev/nullplatform.ts` stands in for service-api; it follows its rules for link actions and is no proof of them.

To run the worker against a real organization, start the image as an agent pin with the settings above, publish the
action specifications on the `connect` link specification
(`POST /link_specification/{id}/action_specification`, once per file), and add the channel.

```
src/index.ts       environment to plugin; src/plugin.ts: the three routes
src/syncAction.ts  the five reads: verify, claim, run, seal, close
src/delete.ts      delete-key: verify, claim, run, report
src/browser.ts     what one action does on a cache: limits, turn, connection, answer
src/connection.ts  the link's cache and its users, one resolver per service
src/cache.ts       one connection, its limits and its closed list of commands
src/scan.ts, src/value.ts     searching and reading
src/names.ts, src/masking.ts  what is hidden of a name and of a value
src/platform.ts, src/seal.ts, src/bridge.ts   nullplatform's API, sealed answers, the bash entrypoint
```
