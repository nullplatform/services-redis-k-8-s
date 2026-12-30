# services-redis-k8s

Nullplatform **dependency service** that runs a **Redis cache inside the Kubernetes cluster** of the agent:
one Deployment and one ClusterIP Service per service instance, no cloud resource involved. Linked
applications receive `<SLUG>_REDIS_HOST`, `<SLUG>_REDIS_PORT` and, when the instance requires a password, the
secret `<SLUG>_REDIS_AUTH`, where `<SLUG>` is the service's slug in upper case.

## What it does

| Capability | Notes |
| :---- | :---- |
| Engine | Redis (official image, pinned in [`values.yaml`](./redis-k8s/values.yaml)), one replica per instance |
| Persistence | None: a cache. No RDB snapshots, no AOF; a restart or a size change starts with an empty cache |
| Size | `XS` to `XL`: CPU and memory limits plus Redis `maxmemory` at ~85% of the memory limit, so Redis evicts (`allkeys-lru`) before the container is OOM-killed. Editable after creation |
| Password | **Require password** (default on): a random 32-character password in a Kubernetes Secret, passed to `redis-server` from the Secret and stored as a secret service attribute. Fixed after creation |
| Placement | Namespace `redis` by default (created if missing), configurable per organization. Resources are named `redis-<instance slug>-<service id prefix>` and labelled `nullplatform.com/service-id` |
| Hardening | Non-root (uid 999), read-only root filesystem, all capabilities dropped, no service account token |
| Day-2 actions | **Purge Cache** (`FLUSHALL`), **Restart Instance** (rollout restart) and **Enable Cache Browser** (below) |
| Cache browser | Search, read and delete keys from the dashboard, with Redis users of its own. See [Cache browser](#cache-browser) |
| Delete | Refused while applications are still linked; removes the Deployment, Service and Secret, keeps the namespace |

## Links

**Connect** (`unique`: one per application) hands the connection to the application through the link's
exported attributes, so nullplatform injects them as environment variables and removes them on unlink.
nullplatform names each variable `<service slug>_<attribute>` in upper case, so a service `orders-cache`
delivers `ORDERS_CACHE_REDIS_HOST`, and two Redis services linked to one application never collide:

| Variable | Value |
| :---- | :---- |
| `<SLUG>_REDIS_HOST` | `<resource name>.<namespace>.svc.cluster.local` |
| `<SLUG>_REDIS_PORT` | `6379` |
| `<SLUG>_REDIS_AUTH` | The password, as a secret variable. Only when the instance requires one |

The application must run in the **same cluster** as the instance: the host is a cluster-internal DNS name.

## Cache browser

The image also holds the worker that lets the dashboard look into an instance through its link
([`worker/`](./worker/README.md)). It connects with two Redis users of its own, one that only reads and one that only
deletes; the application's password and variables are the same with or without it.

- **A new instance** has the two users from its creation, when the tag of its image says Redis 7.2 or later. With a tag
  that says no version (`latest`, `7`, a digest alone) it is created without them.
- **An instance created before** gets them from its **Enable Cache Browser** action. The users are arguments of
  `redis-server`, so the action **restarts Redis and empties the cache**, once. Run it in a quiet moment; running it again
  changes nothing.

The action changes nothing else in the pod, neither the image nor the size. Before touching it, it asks the running
Redis for its version, and refuses if it is older than 7.2, if Redis is not up, or if `explorer_users` is off. If Redis
does not start with the users, the pod is put back as it was, with an empty cache. If the action is stopped half way, run
it again: it finishes, or puts the pod back if Redis did not start.

An update or a size change never adds or removes the users. On an instance that has them, an update to an image whose tag
does not say Redis 7.2 or later is refused before anything changes: that Redis would not start.

Installing the browser takes a second pin of this image, its settings and the link's action specifications: see
[`worker/README.md`](./worker/README.md).

## Layout

```
redis-k8s/
  entrypoint/   entrypoint (agent calls it), service and link (route an action to its workflow)
  workflows/    one YAML per action: create, update, delete, read, link, link-update, unlink,
                purge-cache, restart-instance, enable-cache-browser
  scripts/      the steps the workflows run (context, render + apply, outputs, day-2), and lib, what they share
  manifests/    Deployment + Service and Secret templates
  specs/        service-spec.json.tpl, links/connect.json.tpl, actions/*.json.tpl, and the Cache browser's
                link actions in links/connect/actions/*.json.tpl
  publish/      publishes the service as the package np-redis-k8s (release workflow only)
  values.yaml   static configuration: namespace, image, sizes
worker/         the image's worker: the Cache browser, and the bash entrypoint for everything else
Dockerfile      worker image: worker-bridge's runtime + worker/ + kubectl + yq + this service
mise.toml       run it on your machine as a package (`np package run`)
```

A custom action slug `foo` runs `workflows/foo.yaml`.

Every action that changes something in the cluster first checks that what has the instance's name is labelled with the
service's own id (`nullplatform.com/service-id`), and stops without changing anything when it is not. Every version of
this service has put that label.

## Configuration

[`values.yaml`](./redis-k8s/values.yaml) holds the defaults. Three of them can be overridden from the worker's
environment, so an organization adapts the service without forking it:

| Variable | Default | Purpose |
| :---- | :---- | :---- |
| `REDIS_K8S_NAMESPACE` | `redis` | Namespace for new instances. Existing instances keep theirs (stored as `resource_namespace`). With the Cache browser, its pin needs to know both: `CACHE_BROWSER_NAMESPACES` in [`worker/README.md`](./worker/README.md) |
| `REDIS_K8S_IMAGE` | `redis:8.10.0-alpine3.23` | Redis image for new instances and the next update of existing ones. Mirror it to a private registry here if the cluster cannot pull from Docker Hub |
| `REDIS_K8S_EXPLORER_USERS` | `true` | Whether new instances get the Cache browser's users, and Enable Cache Browser may add them |

To change the sizes, fork the repository and edit `tiers` in `values.yaml` and the table in the service spec.

## Install in your organization

The service is published as the package `np-redis-k8s` (specification "Redis K8s"), visible to every
organization. How installing a package works, how to upgrade and when to fork instead are in the
[package installation guide](https://docs.nullplatform.com/docs/packages/install).

```hcl
module "redis_k8s" {
  source = "git::https://github.com/nullplatform/tofu-modules.git//nullplatform/service_package_installation?ref=v9.16.0"

  nrn                  = var.nrn
  package_slug         = "np-redis-k8s"
  package_version      = "X.Y.Z" # a release of this repository, without the v
  agent_tags_selectors = { cluster = "runtime" } # must match the agent's TAGS
}
```

Prerequisites:

- An agent **in the cluster where the applications run**, whose `TAGS` match the channel's
  `tags_selectors`, with `public.ecr.aws/nullplatform/*` in `worker.allowedRegistries` and `np-redis-k8s` in
  its `worker_orchestrated_packages`.
- The worker runs with the agent's Kubernetes identity, which needs: `get`/`create` on `namespaces`
  (only the first time, when the namespace does not exist), and in the Redis namespace `get`, `create`,
  `patch`, `delete` on `deployments`, `services` and `secrets`, `get`/`list`/`watch` on `pods` and
  `replicasets` (rollout status), and `create` on `pods/exec` (Purge Cache, Enable Cache Browser). Pre-create the namespace to
  drop the cluster-wide permission.

## Local testing

Every step talks to the cluster with the worker's in-cluster identity, and `np package run` (below) does
not forward `KUBECONFIG`, so a local run cannot reach a cluster. Test a change with its **beta image**
instead: each push to a pull request publishes `beta/agent-plugins/services/redis-k8s:test-<branch>-<sha>`
(see [Image tags](#image-tags)); run it on an agent of a test cluster, behind a channel no production
workload selects.

## Run locally as a package

`np package run` runs this service on your machine the way production does: a
local controlplane-agent that registers with the platform, spawns the worker
image built from this repo, and hands it every action routed to it. No cluster,
no publish. The two tasks in `mise.toml` are the whole contract with the CLI:

| Command | Runs | Does |
|---|---|---|
| `np package build --image` | `mise run build:image` | Builds `redis-k8s-worker:dev` |
| `np package run` | `mise run run` | Builds the image, then starts the local agent |

Prerequisites: **Docker** with host networking (Linux as is; on Docker Desktop
enable *host networking*), **[mise](https://mise.jdx.dev)** (`mise trust` once
here), an **`NP_API_KEY`** for the agent to register with, and `np` from the
**alpha** channel, which carries `np package run`:

```bash
curl -fsSL https://cli.nullplatform.com/install.sh | VERSION=alpha sh   # ~/.local/bin/np
np package run --help                                                   # must list --no-forward-env
```

```bash
export NP_API_KEY=...
eval "$(aws configure export-credentials --format env)"   # cloud credentials as variables
np package run --log-level DEBUG                          # Ctrl+C to stop
```

The agent is tagged `package:redis-k8s` and `local:<your user>`. It receives an
action only when the service's notification channel selects those tags, so
point a channel at `local:<your user>` to route work to your machine.

> **Tags decide who gets the work.** Never start a local agent with tags a
> production channel selects: it would receive production actions.

`np package run` forwards your shell's environment to the agent container,
minus what describes your machine (`PATH`, `HOME`, `DOCKER_*`, `KUBECONFIG`,
`AWS_PROFILE` and the other file-pointing AWS variables), and the `run` task
passes the same variables to the worker through an `NP_WORKER_RULES` entry.
Every secret in your shell crosses too, and is readable with `docker inspect`;
pass `--no-forward-env` to forward nothing.

| Variable | Default | Purpose |
|---|---|---|
| `NP_API_KEY` | required | The key the agent registers with (`--api-key` also sets it) |
| `NP_LOG_LEVEL` | `INFO` | Agent log level (`--log-level` also sets it) |
| `NP_PACKAGE_SLUG` | `redis-k8s` | The slug in the `package:<slug>` tag, when published under another slug |
| `NP_LOCAL_USER` | `$USER` | The value of the `local:<user>` tag |
| `NP_AGENT_IMAGE` | `controlplane-agent:latest` | The agent image; needs worker rules (0.11.1+) |

The local run never changes what the platform runs. To ship the change, merge
it: the release publishes the image and registers the artifact.

## CI

| Workflow | When | What |
|---|---|---|
| branch-validation | PR | branch named `feat/…`, `fix/…`, `chore/…` |
| conventional-commit | PR | commit messages (release-please reads them) |
| shellcheck | PR | every bash script |
| worker | PR, and before a release | `worker/`: tests against Redis and Valkey in Docker, typecheck, lint |
| trivy | PR | IaC misconfiguration and image scan, to the Security tab |
| beta | PR (opened, push, reopened) | publish-test-image-oci: pushes `beta/<image>:test-<branch>-<short sha>` and registers it as a nullplatform artifact |
| release | push to `main` | release-please → build and push `vX.Y.Z` and `latest` to ECR Public → nullplatform artifact → GitHub release |
| auto-merge-release | after release | merges the release PR |
| dependabot | daily / weekly | base image and shared workflow bumps |

## Image tags

| Image | Moved by | Use it to |
|---|---|---|
| `agent-plugins/services/<name>:vX.Y.Z` | its release, once | pin an exact version |
| `agent-plugins/services/<name>:latest` | each release | follow the last released version |
| `beta/agent-plugins/services/<name>:test-<branch>-<short sha>` | each push to a pull request of this repository | deploy a change to a test scope before merging it |

Beta images live in a separate repository that the beta role can write and the production role cannot, so a beta can never overwrite a released image. Pull requests from this repository can assume the beta role (fork and bot pull requests are skipped), and the tag carries the commit SHA, so two pull requests never overwrite each other by accident. Nothing deletes beta tags: they are ephemeral by convention. Each beta is also registered as its own nullplatform oci_image artifact (the `beta/` repository, under `NP_ARTIFACT_NRN`), separate from the release artifact, so it can be deployed to a test scope from the platform.

## Publishing

After adding the **Public ECR** service to the application, set in this repository:

| Name | Kind | Value |
|---|---|---|
| `AWS_ROLE_ARN_ECR_PUSH` | secret | the publisher role ARN the Public ECR service returns |
| `NP_ARTIFACT_NRN` | variable | the NRN of the organization that owns the artifacts |

`ARTIFACT_NP_API_KEY` comes from the organization. The release checks all three before building and fails with a clear error if one is missing. Beta images assume the role in the organization secret `AWS_BETA_ROLE_ARN` (no role is written in the workflow) and push to the image's `beta/` repository in ECR Public, which the dispatcher creates together with the production one. In this template repository neither workflow runs.
