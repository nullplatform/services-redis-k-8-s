import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { type Cluster, INSTANCE, PASSWORDS, SERVICE_DIR, redisContainer, runScripts } from "../dev/service";
import { DELETE_USER, READ_USER } from "../src/connection";

// The service's scripts, for what the Cache browser adds to them. Redis keeps nothing on disk, so any change
// to the pod empties the cache, and the pod is replaced and not doubled: one that does not start leaves the
// application without Redis. Only a create and the Enable Cache Browser action may add the two users.

const WITHOUT_USERS = { ...INSTANCE, EXPLORER_AUTH: "", EXPLORER_DELETE_AUTH: "" };
const UPDATE = { SERVICE_ACTION: "update-redis-k8s", SERVICE_ACTION_TYPE: "update" };
const CREATE = { SERVICE_ACTION: "create-redis-k8s", SERVICE_ACTION_TYPE: "create" };
const ENABLE = { SERVICE_ACTION: "enable-cache-browser", SERVICE_ACTION_TYPE: "custom" };
const PRINTED = ["REDIS_AUTH", "EXPLORER_AUTH", "EXPLORER_DELETE_AUTH"];
const OLD_IMAGE = "registry.example.com/redis:7.0.15-alpine";

const on = (cluster: Cluster, scripts: string[], env: Record<string, string>) => runScripts(scripts, env, [], SERVICE_DIR, cluster);
const create = (env: Record<string, string> = {}, cluster: Cluster = {}) => on(cluster, ["prepare_service", "apply_redis"], { ...WITHOUT_USERS, ...CREATE, ...env });
const update = (cluster: Cluster, env: Record<string, string> = {}) => on(cluster, ["prepare_service", "apply_redis"], { ...WITHOUT_USERS, ...UPDATE, ...env });
const enable = (cluster: Cluster, env: Record<string, string> = {}) => on(cluster, ["enable_cache_browser"], { ...WITHOUT_USERS, ...ENABLE, ...env });
/** An instance from before the Cache browser, running. */
const before = (env: Record<string, string> = {}, cluster: Cluster = {}): Cluster => ({ ...create({ EXPLORER_USERS: "false", ...env }, cluster).cluster, restarts: 0 });
const podOf = ({ deployment }: Cluster) => deployment.spec.template;
const MARK = "nullplatform.com/cache-browser-enabling";
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const hasUsers = (cluster: Cluster) => JSON.stringify(podOf(cluster)).includes("--user");

describe("a new instance", () => {
  test("gets both users, each with a password of its own, in the Secret and never in the pod nor in a manifest", () => {
    const { variables, applied, cluster } = runScripts(["prepare_service", "apply_redis"], { ...WITHOUT_USERS, ...CREATE }, PRINTED);
    expect(variables.EXPLORER_AUTH).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(variables.EXPLORER_DELETE_AUTH).toMatch(/^[A-Za-z0-9]{32}$/);
    expect(new Set(Object.values(variables)).size).toBe(3);
    expect(variables.REDIS_AUTH).toBe(PASSWORDS.app);
    expect(cluster.secret).toEqual({
      "redis-password": PASSWORDS.app, "explorer-password": variables.EXPLORER_AUTH!, "explorer-delete-password": variables.EXPLORER_DELETE_AUTH!,
      "explorer-password-sha256": sha256(variables.EXPLORER_AUTH!), "explorer-delete-password-sha256": sha256(variables.EXPLORER_DELETE_AUTH!),
    });
    // What is applied stays in an annotation of what it creates.
    for (const secret of [variables.EXPLORER_AUTH!, variables.EXPLORER_DELETE_AUTH!, sha256(variables.EXPLORER_AUTH!)]) expect(Object.values(applied).join("")).not.toContain(secret);
    // Without a password for the application the Secret is there all the same, for the pod to start.
    const open = runScripts(["prepare_service", "apply_redis"], { ...WITHOUT_USERS, ...CREATE, REQUIRE_AUTH: "false", REDIS_AUTH: "" });
    expect(parse(open.applied["secret.yaml"]!.replace("---", ""))).toMatchObject({ kind: "Secret", stringData: {} });
    expect(Object.keys(open.cluster.secret!)).toHaveLength(4);
  });

  test("works without them when the setting is off, or when the image's tag does not say 7.2 or later", () => {
    expect(hasUsers(create({ EXPLORER_USERS: "false" }).cluster)).toBe(false);
    const images: Array<[string, boolean]> = [
      ["redis:7.0.15", false], [OLD_IMAGE, false], ["redis:6-alpine", false], ["redis:7", false], ["redis:latest", false], ["redis", false], ["host:5000/redis", false], ["redis@sha256:80ab", false], ["redis:20261201", false],
      ["redis:7.2", true], ["redis:7.10.1-alpine", true], ["redis:8-alpine", true], ["host:5000/mirror/valkey:9.0.1@sha256:80ab", true], ["redis:v7.4.2", true], [INSTANCE.REDIS_IMAGE!, true],
    ];
    for (const [REDIS_IMAGE, users] of images) {
      const { exitCode, cluster } = create({ REDIS_IMAGE });
      expect([REDIS_IMAGE, exitCode, hasUsers(cluster)]).toEqual([REDIS_IMAGE, 0, users]);
    }
  });

  test("without a password for the application gets the users, and its application still needs none", () => {
    const { env, container } = redisContainer({ ...INSTANCE, REQUIRE_AUTH: "false", REDIS_AUTH: "" });
    expect(Object.keys(env).sort()).toEqual(["EXPLORER_DELETE_PASSWORD_SHA256", "EXPLORER_PASSWORD_SHA256"]);
    expect(container.args[0]).not.toContain("--requirepass");
  });

  test("the users have the names the worker connects with, and no script prints a password nor gives one of the two to a process", () => {
    const { container } = redisContainer(INSTANCE);
    expect([...container.args[0]!.matchAll(/--user (\S+)/g)].map((match) => match[1])).toEqual([READ_USER, DELETE_USER]);
    const secret = { "redis-password": PASSWORDS.app, "explorer-password": PASSWORDS.read, "explorer-delete-password": PASSWORDS.delete };
    const runs = [on({ ...create().cluster, secret }, ["prepare_service", "apply_redis", "write_service_outputs"], { ...INSTANCE, ...UPDATE }), on({ ...before(), secret }, ["enable_cache_browser"], { ...INSTANCE, ...ENABLE })];
    for (const { exitCode, output, kubectl, arguments: given, bodies, modes } of runs) {
      expect(exitCode).toBe(0);
      for (const password of Object.values(PASSWORDS)) expect(`${output}${kubectl}`).not.toContain(password);
      for (const password of [PASSWORDS.read, PASSWORDS.delete]) expect([given.includes(password), bodies.includes(password)]).toEqual([false, true]);
      expect(modes.trim()).toBe("drwx------");
    }
    // redis-server gets them as `#<SHA-256>`.
    expect(container.args[0]!.match(/ on "[^"]*"/g)).toEqual([' on "#$EXPLORER_PASSWORD_SHA256"', ' on "#$EXPLORER_DELETE_PASSWORD_SHA256"']);
  });

  test("a call to the platform that fails is the script's failure, and leaves no file behind", () => {
    for (const run of [runScripts(["write_service_outputs"], { ...INSTANCE, NP_FAILS: "1" }), enable(before(), { NP_FAILS: "1" })]) {
      expect(run.exitCode).not.toBe(0);
      expect(existsSync(run.np.split("\n").find((line) => line.endsWith("/body.json"))!)).toBe(false);
    }
  });
});

describe("Enable Cache Browser", () => {
  test("adds the users to the running pod and changes nothing else in it, with one restart", () => {
    for (const env of [{}, { REQUIRE_AUTH: "false", REDIS_AUTH: "" }] as Array<Record<string, string>>) {
      const old = before(env);
      // Today's image and size are not the instance's: neither is applied here.
      const { exitCode, cluster, bodies } = enable(old, { ...env, REDIS_IMAGE: "redis:9.0.0", MAXMEMORY: "1mb", MEMORY_LIMIT: "2Mi" });
      expect([exitCode, cluster.restarts]).toEqual([0, 1]);
      // What a create with the users gives, and so what the next update renders.
      expect(podOf(cluster)).toEqual(podOf(create(env).cluster));
      expect(Object.keys(cluster.secret!).sort()).toEqual([...Object.keys(old.secret ?? {}), "explorer-delete-password", "explorer-delete-password-sha256", "explorer-password", "explorer-password-sha256"].sort());
      expect(cluster.secret!).toMatchObject(old.secret ?? {});
      expect(JSON.parse(bodies)).toEqual({ attributes: { explorer_auth: cluster.secret!["explorer-password"]!, explorer_delete_auth: cluster.secret!["explorer-delete-password"]! } });
      expect(cluster.deployment.metadata).toMatchObject({ annotations: old.deployment.metadata.annotations ?? {} });
      expect(Object.keys(cluster.deployment.metadata.annotations ?? {})).not.toContain(MARK);
      expect(update(cluster, env).cluster.restarts).toBe(1);
    }
  });

  test("run again it changes nothing, whatever the image is today, and stores the passwords the pod has", () => {
    const { cluster } = enable(before());
    const again = enable(cluster, { REDIS_IMAGE: "redis:9.0.0" });
    expect([again.exitCode, again.cluster]).toEqual([0, cluster]);
    expect(again.bodies).toContain(cluster.secret!["explorer-password"]!);
  });

  test("refuses before it touches anything: the setting off, a Redis older than 7.2, or one it cannot ask", () => {
    const cases: Array<[Cluster, Record<string, string>, string]> = [
      [before(), { EXPLORER_USERS: "false" }, "REDIS_K8S_EXPLORER_USERS"],
      // The version is the running one: a new tag in the settings says nothing about it, nor does its own.
      [before({ REDIS_IMAGE: OLD_IMAGE }, { version: "7.0.15" }), {}, "runs Redis 7.0"],
      [before({ REDIS_IMAGE: "redis:latest" }, { version: "6.2.14" }), {}, "runs Redis 6.2"],
      [{ ...before(), version: "unknown" }, {}, "could not read the Redis version"],
      [{ ...before(), fails: ["exec -n"] }, {}, "could not ask"],
      [{}, {}, "there is no deployment"],
      [before(), { REDIS_AUTH: "" }, "requires a password"],
    ];
    const down = before();
    delete down.deployment.status.availableReplicas;
    cases.push([down, {}, "not up and settled"]);
    const byHand = before();
    podOf(byHand).spec.containers[0].args = ["exec redis-server /etc/redis.conf"];
    cases.push([byHand, {}, "is not the one this service gives it"]);
    for (const [cluster, env, message] of cases) {
      const run = enable(cluster, env);
      expect([message, run.exitCode, run.output.includes(message), run.output.includes("nothing was changed")]).toEqual([message, 1, true, true]);
      expect(run.cluster).toEqual({ restarts: 0, ...cluster });
      expect(run.kubectl).not.toMatch(/^(apply|patch|rollout|create|delete)/m);
      expect(run.np).toBe("");
    }
  });

  test("a pod that does not start with the users is put back as it was", () => {
    const old = before();
    // The version it says is fine, and it does not start all the same.
    const run = enable({ ...old, fails: ["rollout status"] });
    expect(run.exitCode).toBe(1);
    expect(podOf(run.cluster)).toEqual(podOf(old));
    expect(run.np).toBe("");
    const noPassword = before({ REQUIRE_AUTH: "false", REDIS_AUTH: "" });
    expect(podOf(enable({ ...noPassword, fails: ["rollout status"] }, { REQUIRE_AUTH: "false", REDIS_AUTH: "" }).cluster)).toEqual(podOf(noPassword));
  });

  test("a pod that does not start is put back by the next run too, when the first one was stopped", () => {
    for (const [env, annotations] of [[{}, { "kubectl.kubernetes.io/last-applied-configuration": "{}" }], [{ REQUIRE_AUTH: "false", REDIS_AUTH: "" }, undefined]] as Array<[Record<string, string>, Record<string, string> | undefined]>) {
      const old = before(env);
      old.deployment.metadata.annotations = annotations;
      for (const dies of ["rollout status", "patch deployment"]) {
        const cut = enable({ ...structuredClone(old), usersFail: true, dies }, env);
        expect([dies, cut.exitCode, hasUsers(cut.cluster)]).toEqual([dies, 1, dies === "rollout status"]);
        const again = enable(cut.cluster, env);
        expect([dies, again.exitCode, again.cluster.deployment.status.availableReplicas]).toEqual([dies, 1, 1]);
        expect(again.output).toContain("the Cache browser's users were not added; np-redis-demo runs as before, with an empty cache");
        expect(podOf(again.cluster)).toEqual(podOf(old));
        expect(again.cluster.deployment.metadata.annotations ?? {}).toEqual(annotations ?? {});
        expect(again.np).toBe("");
        // And as it was, an update restarts nothing.
        expect(update(again.cluster, env).cluster.restarts).toBe(again.cluster.restarts);
      }
    }
  });

  test("stopped after the pod started, the next run finishes: the mark goes, and nothing restarts", () => {
    const cut = enable({ ...before(), dies: "rollout status" });
    expect(cut.cluster.deployment.metadata.annotations).toEqual({ [MARK]: "true" });
    const again = enable(cut.cluster);
    expect([again.exitCode, again.cluster.restarts, again.cluster.deployment.metadata.annotations]).toEqual([0, 1, {}]);
    expect(again.bodies).toContain(again.cluster.secret!["explorer-password"]!);
  });

  test("whatever fails after the restart, the last line says how Redis is left and what to do", () => {
    const notReady = enable({ ...before(), fails: ["rollout status"] });
    expect(notReady.output).toContain("ERROR: the Cache browser's users were not added. deployment/np-redis-demo was put back as it was, and Redis is not ready yet. See why with: kubectl describe pod -n np-services -l app.kubernetes.io/instance=np-redis-demo");
    const stuck = enable({ ...enable({ ...before(), usersFail: true, dies: "rollout status" }).cluster, fails: ["patch deployment"] });
    expect(stuck.output).toContain("run: kubectl rollout undo deployment/np-redis-demo -n np-services");
    expect([notReady.exitCode, stuck.exitCode]).toEqual([1, 1]);
    // Put back or not, a run after that one can still do it.
    expect(podOf(enable({ ...stuck.cluster, fails: [] }).cluster)).toEqual(podOf(before()));
  });

  test("an instance that had the users before is not touched when Redis is down for another reason", () => {
    const cluster = { ...enable(before()).cluster, down: true };
    const run = enable(cluster);
    expect([run.exitCode, run.cluster]).toEqual([1, cluster]);
    expect(run.output).toMatch(/Redis is not ready in np-redis-demo.*kubectl describe pod.*nothing was changed/);
    expect(run.kubectl).not.toMatch(/^(apply|patch|annotate|create|delete)/m);
  });

  test("stopped at any step, a later update restarts nothing, and running it again finishes it", () => {
    for (const fails of ["apply -f", "patch deployment", "rollout status"]) {
      const stopped = enable({ ...before(), fails: [fails] }).cluster;
      const { restarts } = stopped;
      const cluster = { ...stopped, fails: [] };
      const updated = update(cluster);
      expect([fails, updated.exitCode, updated.cluster.restarts, hasUsers(updated.cluster)]).toEqual([fails, 0, restarts, false]);
      const again = enable(cluster);
      expect([fails, again.exitCode, again.cluster.restarts, hasUsers(again.cluster)]).toEqual([fails, 0, restarts! + 1, true]);
      // The passwords the first run left in the Secret are the ones used.
      if (stopped.secret!["explorer-password"]) expect(again.cluster.secret).toEqual(stopped.secret);
    }
  });
});

describe("a service whose attributes name another instance", () => {
  // What build_context leaves for a service edited so: the other one's name and namespace, and its own id.
  const OTHER = { SERVICE_ID: "svc-other", LINK_ID: "" };
  const ACTIONS: Array<[string, string[], Record<string, string>]> = [
    ["an update", ["prepare_service", "apply_redis", "write_service_outputs"], UPDATE],
    ["a resize", ["prepare_service", "apply_redis", "write_service_outputs"], { ...UPDATE, MAXMEMORY: "435mb" }],
    ["Enable", ["enable_cache_browser"], ENABLE],
    ["a delete", ["delete_redis"], { SERVICE_ACTION_TYPE: "delete" }],
    ["a purge", ["purge_cache"], { SERVICE_ACTION_TYPE: "custom" }],
    ["a restart", ["restart_redis"], { SERVICE_ACTION_TYPE: "custom" }],
    ["a create", ["prepare_service", "apply_redis", "write_service_outputs"], CREATE],
  ];

  test("changes nothing of it, does not read its passwords, and stores nothing", () => {
    for (const cluster of [before(), create().cluster]) {
      for (const [action, scripts, env] of ACTIONS) {
        const run = on(cluster, scripts, { ...WITHOUT_USERS, ...env, ...OTHER });
        expect([action, run.exitCode, run.cluster, run.np]).toEqual([action, 1, cluster, ""]);
        expect(run.output).toContain("deployment/np-redis-demo in np-services belongs to another service (its label nullplatform.com/service-id), not to svc-other: nothing was changed");
        expect(run.kubectl.trim().split("\n")).toHaveLength(1);
        // And the same action, of its own service, goes on.
        expect([action, on(cluster, scripts, { ...WITHOUT_USERS, ...env }).exitCode]).toEqual([action, 0]);
      }
    }
  });

  test("nor when only its Service or its Secret is left, nor when it does not say whose it is or cannot be asked", () => {
    const { deployment, ...left } = create().cluster;
    for (const [cluster, words] of [
      [left, "service/np-redis-demo in np-services belongs to another service"],
      [{ secret: left.secret, secretLabels: left.secretLabels }, "secret/np-redis-demo in np-services belongs to another service"],
      [{ ...left, deployment: { ...deployment, metadata: { ...deployment.metadata, labels: {} } } }, "deployment/np-redis-demo in np-services has no label nullplatform.com/service-id"],
      [{ ...left, deployment, fails: ["get deployment"] }, "could not check which service deployment/np-redis-demo"],
    ] as Array<[Cluster, string]>) {
      for (const [action, scripts, env] of ACTIONS) {
        const run = on(cluster, scripts, { ...WITHOUT_USERS, ...env, ...OTHER });
        expect([action, run.exitCode, run.output.includes(words), run.output.includes("nothing was changed")]).toEqual([action, 1, true, true]);
        expect([action, run.kubectl.split("\n").some((call) => /^(apply|patch|annotate|create|delete|rollout|exec)/.test(call)), run.np]).toEqual([action, false, ""]);
        expect(run.kubectl).not.toMatch(/get secret .*-o json$/m);
      }
    }
  });

  test("a first create, and an update or a delete of an instance that is gone, find nobody there and go on", () => {
    for (const [action, scripts, env] of ACTIONS.filter(([name]) => ["a create", "an update", "a delete"].includes(name))) expect([action, on({}, scripts, { ...WITHOUT_USERS, ...env, ...OTHER }).exitCode]).toEqual([action, 0]);
    // The create derives the name from the service.
    const run = runScripts(["prepare_service", "apply_redis"], { ...WITHOUT_USERS, ...CREATE, ...OTHER, K8S_NAME: "", SERVICE_SLUG: "cache" }, ["K8S_NAME"]);
    expect([run.exitCode, run.variables.K8S_NAME, run.cluster.deployment.metadata.labels["nullplatform.com/service-id"]]).toEqual([0, "redis-cache-svcother", "svc-other"]);
  });

  test("every version labelled what it created: the manifest does, in all that has the instance's name", () => {
    for (const file of ["redis.yaml.tpl", "secret.yaml.tpl"]) {
      const text = readFileSync(join(SERVICE_DIR, "manifests", file), "utf8");
      for (const document of text.split(/^---$/m).filter((part) => part.includes("kind:"))) expect(document).toMatch(/^metadata:\n(?: {2}.*\n)*? {4}nullplatform\.com\/service-id: "\$\{SERVICE_ID\}"/m);
    }
  });
});

describe("an update", () => {
  test("of an instance without the users renders the pod without them, whatever the setting, the service or the Secret say", () => {
    const old = before();
    for (const secret of [old.secret!, { ...old.secret, "explorer-password": PASSWORDS.read, "explorer-delete-password": PASSWORDS.delete }]) {
      for (const env of [{}, INSTANCE]) {
        const { exitCode, cluster } = update({ ...old, secret }, env);
        expect([exitCode, cluster.restarts, hasUsers(cluster)]).toEqual([0, 0, false]);
      }
    }
    // A size change restarts it, and adds none either.
    const resized = update(old, { MAXMEMORY: "435mb" }).cluster;
    expect([resized.restarts, hasUsers(resized)]).toEqual([1, false]);
  });

  test("of an instance with them keeps them, with the passwords the pod reads, also with the setting off", () => {
    const { cluster } = create();
    for (const env of [{}, { EXPLORER_USERS: "false" }, { EXPLORER_AUTH: PASSWORDS.read, EXPLORER_DELETE_AUTH: PASSWORDS.delete }] as Array<Record<string, string>>) {
      const updated = update(cluster, env);
      expect([updated.exitCode, updated.cluster.restarts, updated.cluster.secret]).toEqual([0, cluster.restarts, cluster.secret]);
    }
  });

  test("refuses before it touches anything when the users would keep Redis from starting", () => {
    const { cluster } = create();
    for (const [state, env] of [[cluster, { REDIS_IMAGE: OLD_IMAGE }], [cluster, { REDIS_IMAGE: "redis:latest" }], [{ ...cluster, secret: { "redis-password": PASSWORDS.app } }, {}]] as Array<[Cluster, Record<string, string>]>) {
      const run = update(state, env);
      expect([run.exitCode, run.output.includes("nothing was changed"), run.cluster]).toEqual([1, true, state]);
    }
    // Without the users the image is the installation's business, as it always was.
    expect(update(before(), { REDIS_IMAGE: OLD_IMAGE }).exitCode).toBe(0);
  });
});

describe("what is stored and handed over", () => {
  const schemaOf = (file: string) => JSON.parse(readFileSync(join(SERVICE_DIR, "specs", file), "utf8")).attributes.schema.properties as Record<string, Record<string, unknown>>;

  test("the service keeps the two passwords as secrets that are not exported nor shown", () => {
    const { bodies } = runScripts(["write_service_outputs"], INSTANCE);
    expect(JSON.parse(bodies)).toEqual({
      attributes: {
        size: "L", require_auth: true, redis_image: INSTANCE.REDIS_IMAGE!, cpu_limit: "1000m", memory_limit: "1024Mi", maxmemory: "870mb", redis_host: INSTANCE.REDIS_HOST!, redis_port: 6379,
        resource_name: "np-redis-demo", resource_namespace: "np-services", redis_auth: PASSWORDS.app, explorer_auth: PASSWORDS.read, explorer_delete_auth: PASSWORDS.delete,
      },
    });
    for (const name of ["explorer_auth", "explorer_delete_auth"]) expect(schemaOf("service-spec.json.tpl")[name]).toMatchObject({ type: "string", secret: true, visibleOn: [], editableOn: [] });
    for (const name of ["explorer_auth", "explorer_delete_auth"]) expect("export" in schemaOf("service-spec.json.tpl")[name]!).toBe(false);
    expect(runScripts(["write_service_outputs"], WITHOUT_USERS).bodies).not.toContain("explorer");
  });

  test("the application's link gets what it always got", () => {
    expect(Object.keys(schemaOf("links/connect.json.tpl")).filter((name) => name.includes("explorer"))).toEqual([]);
    const { np } = runScripts(["write_link_outputs"], { ...INSTANCE, LINK_ID: "lnk-1" });
    expect(np).toContain(PASSWORDS.app);
    expect(np).not.toContain(PASSWORDS.read);
    expect(np).not.toContain(PASSWORDS.delete);
  });

  test("every variable a step needs is handed over by the steps before it", () => {
    for (const name of ["create", "update", "enable-cache-browser"]) {
      const { steps } = parse(readFileSync(join(SERVICE_DIR, `workflows/${name}.yaml`), "utf8")) as { steps: Array<{ name: string; output?: Array<{ name: string }> }> };
      const outputs = (step: string) => steps.find((candidate) => candidate.name === step)!.output!.map((output) => output.name);
      expect([name, outputs("build context")]).toEqual([name, expect.arrayContaining(["EXPLORER_USERS", "EXPLORER_AUTH", "EXPLORER_DELETE_AUTH"])]);
      if (name !== "enable-cache-browser") expect([name, outputs("prepare service")]).toEqual([name, expect.arrayContaining(["EXPLORER_AUTH", "EXPLORER_DELETE_AUTH"])]);
    }
  });

  test("the action is offered by the service", () => {
    const service = JSON.parse(readFileSync(join(SERVICE_DIR, "specs/service-spec.json.tpl"), "utf8"));
    expect(service.available_actions).toContain(JSON.parse(readFileSync(join(SERVICE_DIR, "specs/actions/enable-cache-browser.json.tpl"), "utf8")).slug);
    expect(readFileSync(join(SERVICE_DIR, "publish/main.tf"), "utf8")).toContain('"enable-cache-browser"');
  });
});
