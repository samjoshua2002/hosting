// Relationships between projects ("watch uses postgres"). Connecting sets the right env var on the app
// (built from the database's stored credentials, which never leave the machines and this server),
// opens a tunnel when they run on different machines, records the link, and restarts the app.
import { randomBytes } from "node:crypto";
import { ENV_KEY_RE, ensureAgent, listManifests } from "./agent";
import { getVms, type VmConfig } from "./config";
import { projectType } from "./project-type";
import { mapLimit, run, shq, withVm } from "./ssh";
import { linkTunnel } from "./tunnels";
import type { ProjectManifest } from "./types";

const P = '"$HOME/.hosting/projects"';

interface Where {
  vm: VmConfig;
  m: ProjectManifest;
}

async function locate(name: string): Promise<Where[]> {
  const found = await mapLimit(getVms(), 12, async (vm) => {
    try {
      const ms = await withVm(vm, (c) => listManifests(c));
      const m = ms.find((x) => x.name === name);
      return m ? [{ vm, m }] : [];
    } catch {
      return [];
    }
  });
  return found.flat();
}

export type Engine = "postgres" | "mysql" | "mongo" | "redis";

export function engineOf(m: Pick<ProjectManifest, "start" | "build">): Engine | null {
  const s = `${m.start} ${m.build}`;
  if (/postgres/.test(s)) return "postgres";
  if (/mysql|mariadb/.test(s)) return "mysql";
  if (/mongo/.test(s)) return "mongo";
  if (/redis/.test(s)) return "redis";
  return null;
}

/** The project's env values, read on its machine. Server-side only. */
async function readEnv(vm: VmConfig, name: string): Promise<Record<string, string>> {
  return withVm(vm, async (c) => {
    const r = await run(
      c,
      `f=${P}/${name}.env; [ -f "$f" ] || exit 0; set -a; . "$f"; set +a; for k in $(cut -d= -f1 "$f" | grep -E '^[A-Za-z_][A-Za-z0-9_]*$'); do printf '%s\\0%s\\0' "$k" "\${!k}"; done`,
      { timeoutMs: 15_000 },
    );
    const parts = r.stdout.split("\0");
    const env: Record<string, string> = {};
    for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i]) env[parts[i]] = parts[i + 1];
    return env;
  });
}

async function readUrl(vm: VmConfig, name: string): Promise<string> {
  return withVm(vm, async (c) => (await run(c, `cat ${P}/${name}.url 2>/dev/null || true`, { timeoutMs: 15_000 })).stdout.trim());
}

const enc = encodeURIComponent;

function defaultEnv(target: ProjectManifest, engine: Engine | null): string {
  if (engine === "mongo") return "MONGODB_URI";
  if (engine === "redis") return "REDIS_URL";
  if (engine) return "DATABASE_URL";
  return `${target.name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_URL`;
}

/** Set or remove env keys (null removes) and save the manifest's links, on one machine; then restart. */
async function editApp(vm: VmConfig, app: string, changes: Record<string, string | null>, uses: ProjectManifest["uses"]): Promise<void> {
  await withVm(vm, async (c) => {
    await ensureAgent(c);
    const keys = Object.keys(changes).filter((k) => ENV_KEY_RE.test(k));
    const drop = keys.length ? keys.map((k) => `-e ${shq(`^${k}=`)}`).join(" ") : "-e '^$'";
    const lines = Object.entries(changes)
      .filter(([, v]) => v !== null)
      .map(([k, v]) => `${k}=${shq(v!)}\n`)
      .join("");
    const r1 = await run(c, `umask 077; f=${P}/${app}.env; touch "$f"; { grep -v ${drop} "$f"; cat; } > "$f.tmp" && mv -f "$f.tmp" "$f"`, { stdin: lines, timeoutMs: 15_000 });
    if (r1.code !== 0) throw new Error(`could not update ${app}'s env on ${vm.name}`);
    const cur = await run(c, `cat ${P}/${app}.json`, { timeoutMs: 15_000 });
    const m = JSON.parse(cur.stdout) as ProjectManifest;
    const envKeys = new Set(m.envKeys);
    for (const [k, v] of Object.entries(changes)) {
      if (v === null) envKeys.delete(k);
      else envKeys.add(k);
    }
    const next: ProjectManifest = { ...m, uses: uses?.length ? uses : undefined, envKeys: [...envKeys], updatedAt: new Date().toISOString() };
    const b64 = Buffer.from(JSON.stringify(next)).toString("base64");
    const r2 = await run(c, `umask 077; echo ${b64} | base64 -d > ${P}/${app}.json.tmp && mv -f ${P}/${app}.json.tmp ${P}/${app}.json`, { timeoutMs: 15_000 });
    if (r2.code !== 0) throw new Error(`could not save ${app} on ${vm.name}`);
    // the start script reads the env file, so a restart picks the change up
    if (m.start) await run(c, `systemctl --user restart hosting-${app}.service`, { timeoutMs: 30_000 });
  });
}

export interface ConnectionPlan {
  /** env values per app machine */
  envFor: (vm: VmConfig) => Promise<Record<string, string>>;
  link: { name: string; env: string; keys: string[] };
  notes: string[];
}

/**
 * Work out what an app on these machines needs to reach `to` (env values, tunnels opened, MySQL app
 * database created). Used by connectProjects and when a service is created already connected.
 */
export interface ConnectOptions {
  /** the database to use (created if missing) instead of the default app database */
  database?: string;
  /** a login just for this app (random password, rights on its database only) instead of root */
  ownUser?: string;
  /** setting names: laravel (DB_DATABASE, DB_USERNAME, DB_PASSWORD) or plain (DB_NAME, DB_USER, DB_PASS); both = all of them */
  names?: "laravel" | "plain" | "both";
}

export async function planConnection(appVms: VmConfig[], existingUses: ProjectManifest["uses"], to: string, envName?: string, opts: ConnectOptions = {}): Promise<ConnectionPlan> {
  const targets = await locate(to);
  if (!targets.length) throw new Error(`no project called ${to} on a reachable machine`);
  const target = targets[0];
  const apps = appVms.map((vm) => ({ vm }));
  const engine = projectType(target.m) === "database" ? engineOf(target.m) : null;
  const key = envName && /^[A-Za-z_][A-Za-z0-9_]*$/.test(envName) ? envName : defaultEnv(target.m, engine);
  const notes: string[] = [];

  // what the app should connect to, per app machine
  let value: (vm: VmConfig) => Promise<string>;
  // the separate settings PHP/Laravel, Rails, Django and friends read (only for the first SQL database)
  let parts: Record<string, string> = {};
  if (engine) {
    if (!target.m.port) throw new Error(`${to} has no port`);
    const env = await readEnv(target.vm, to);
    const port = target.m.port;
    let url = {
      postgres: () => `postgresql://${enc(env.POSTGRES_USER || "postgres")}:${enc(env.POSTGRES_PASSWORD ?? "")}@127.0.0.1:${port}/${enc(env.POSTGRES_DB || env.POSTGRES_USER || "postgres")}`,
      mysql: () => `mysql://root:${enc(env.MYSQL_ROOT_PASSWORD ?? "")}@127.0.0.1:${port}/${enc(env.MYSQL_DATABASE || "app")}`,
      mongo: () => `mongodb://${enc(env.MONGO_INITDB_ROOT_USERNAME || "admin")}:${enc(env.MONGO_INITDB_ROOT_PASSWORD ?? "")}@127.0.0.1:${port}/?authSource=admin`,
      redis: () => (env.REDIS_PASSWORD ? `redis://:${enc(env.REDIS_PASSWORD)}@127.0.0.1:${port}` : `redis://127.0.0.1:${port}`),
    }[engine]();
    value = async () => url;
    const sqlTaken = (existingUses ?? []).some((u) => u.name !== to && u.keys?.includes("DB_HOST"));
    const sql = engine === "mysql" || engine === "postgres";
    if (opts.database && !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(opts.database)) throw new Error("database: letters, digits and _");
    if (opts.ownUser && !/^[a-z_][a-z0-9_]{0,30}$/.test(opts.ownUser)) throw new Error("own_user: lowercase letters, digits and _");
    let dbName = opts.database || (engine === "mysql" ? env.MYSQL_DATABASE || "app" : env.POSTGRES_DB || env.POSTGRES_USER || "postgres");
    let user = engine === "mysql" ? "root" : env.POSTGRES_USER || "postgres";
    let pass = engine === "mysql" ? (env.MYSQL_ROOT_PASSWORD ?? "") : (env.POSTGRES_PASSWORD ?? "");
    // the app's own login: made on the database server here, the password goes straight into the app's settings
    if (sql && opts.ownUser) {
      const pw = randomBytes(18).toString("hex");
      const container = (target.m.start.match(/--name\s+(\S+)/)?.[1] ?? "").replace(/\$PORT|\$\{PORT\}/g, String(port));
      if (!/^[A-Za-z0-9_.-]+$/.test(container)) throw new Error(`can't tell ${to}'s container`);
      const u = opts.ownUser;
      const script =
        engine === "mysql"
          ? `set -a; . ${P}/${to}.env; set +a; export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; read -r PW; printf "CREATE DATABASE IF NOT EXISTS \\\`${dbName}\\\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;\\nCREATE USER IF NOT EXISTS '${u}'@'%%' IDENTIFIED BY '%s';\\nALTER USER '${u}'@'%%' IDENTIFIED BY '%s';\\nGRANT ALL PRIVILEGES ON \\\`${dbName}\\\`.* TO '${u}'@'%%';\\nFLUSH PRIVILEGES;\\n" "$PW" "$PW" | docker exec -i -e MYSQL_PWD ${container} mysql -uroot`
          : `set -a; . ${P}/${to}.env; set +a; read -r PW; U="\${POSTGRES_USER:-postgres}"; docker exec ${container} psql -U "$U" -tAc "SELECT 1 FROM pg_database WHERE datname='${dbName}'" | grep -q 1 || docker exec ${container} psql -U "$U" -c 'CREATE DATABASE "${dbName}"'; printf "DO \\$\\$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='${u}') THEN CREATE ROLE ${u} LOGIN; END IF; END \\$\\$;\\nALTER ROLE ${u} WITH LOGIN PASSWORD '%s';\\nALTER DATABASE \\"${dbName}\\" OWNER TO ${u};\\n" "$PW" | docker exec -i ${container} psql -U "$U" -v ON_ERROR_STOP=1 -d postgres`;
      const r = await withVm(target.vm, (c) => run(c, script, { stdin: `${pw}\n`, timeoutMs: 60_000 }));
      if (r.code !== 0) throw new Error(`couldn't create the login ${u} on ${to}: ${r.stderr.replace(/.*Using a password.*\n?/g, "").trim().slice(0, 200)}`);
      user = u;
      pass = pw;
      notes.push(`login ${u} with rights on ${dbName} only`);
    }
    if (sql && (opts.database || opts.ownUser)) {
      const scheme = engine === "mysql" ? "mysql" : "postgresql";
      url = `${scheme}://${enc(user)}:${enc(pass)}@127.0.0.1:${port}/${enc(dbName)}`;
    }
    if (sql && !sqlTaken) {
      const names = opts.names ?? "laravel";
      parts = { DB_CONNECTION: engine === "mysql" ? "mysql" : "pgsql", DB_HOST: "127.0.0.1", DB_PORT: String(port) };
      if (names !== "plain") Object.assign(parts, { DB_DATABASE: dbName, DB_USERNAME: user, DB_PASSWORD: pass });
      if (names !== "laravel") Object.assign(parts, { DB_NAME: dbName, DB_USER: user, DB_PASS: pass });
    }
    dbName = parts.DB_DATABASE ?? parts.DB_NAME ?? dbName;
    if (engine === "redis") parts = { REDIS_HOST: "127.0.0.1", REDIS_PORT: String(port), REDIS_PASSWORD: env.REDIS_PASSWORD ?? "" };
    // other machines reach the database through a tunnel on the same port
    for (const a of apps) {
      if (a.vm.name === target.vm.name) continue;
      const t = await linkTunnel(a.vm, target.vm, [port]);
      if (t.skipped.includes(port)) throw new Error(`port ${port} is already used by something else on ${a.vm.name}, so the tunnel can't open there`);
      notes.push(`tunnel ${a.vm.name} → ${target.vm.name} on :${port}`);
    }
  } else {
    const link = await readUrl(target.vm, to);
    value = async (vm) => {
      if (vm.name === target.vm.name && target.m.port) return `http://127.0.0.1:${target.m.port}`;
      if (link) return link;
      throw new Error(`${to} has no link that ${vm.name} can reach; give it a public or private link first`);
    };
  }

  // MySQL starts without an app database: create it so DB_DATABASE works straight away
  if (engine === "mysql") {
    const db = parts.DB_DATABASE ?? parts.DB_NAME ?? opts.database ?? "app";
    const container = (target.m.start.match(/--name\s+(\S+)/)?.[1] ?? "").replace(/\$PORT|\$\{PORT\}/g, String(target.m.port));
    if (/^[A-Za-z0-9_]{1,64}$/.test(db) && /^[A-Za-z0-9_.-]+$/.test(container)) {
      const r = await withVm(target.vm, (c) =>
        run(
          c,
          `set -a; . ${P}/${to}.env; set +a; export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"; docker exec -i -e MYSQL_PWD ${container} mysql -uroot -e 'CREATE DATABASE IF NOT EXISTS \`${db}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'`,
          { timeoutMs: 30_000 },
        ),
      );
      notes.push(r.code === 0 ? `database "${db}" ready` : `couldn't create database "${db}": ${r.stderr.trim().slice(0, 120)}`);
    }
  }

  const keys = [key, ...Object.keys(parts)];
  return { envFor: async (vm) => ({ [key]: await value(vm), ...parts }), link: { name: to, env: key, keys }, notes };
}

export async function connectProjects(from: string, to: string, envName?: string, opts: ConnectOptions = {}): Promise<string> {
  if (from === to) throw new Error("pick two different projects");
  const apps = await locate(from);
  if (!apps.length) throw new Error(`no project called ${from} on a reachable machine`);
  const plan = await planConnection(
    apps.map((a) => a.vm),
    apps[0].m.uses,
    to,
    envName,
    opts,
  );
  const uses = [...(apps[0].m.uses ?? []).filter((u) => u.name !== to), plan.link];
  await mapLimit(apps, 8, async (a) => editApp(a.vm, from, await plan.envFor(a.vm), uses));
  return `Connected ${from} → ${to}: set ${plan.link.keys.join(", ")} on ${apps.map((a) => a.vm.name).join(", ")} and restarted ${from}.${plan.notes.length ? ` (${plan.notes.join("; ")})` : ""}`;
}

export async function disconnectProjects(from: string, to: string): Promise<string> {
  const apps = await locate(from);
  if (!apps.length) throw new Error(`no project called ${from} on a reachable machine`);
  const link = apps[0].m.uses?.find((u) => u.name === to);
  if (!link) throw new Error(`${from} isn't connected to ${to}`);
  const uses = (apps[0].m.uses ?? []).filter((u) => u.name !== to);
  const keys = link.keys?.length ? link.keys : [link.env];
  await mapLimit(apps, 8, async (a) => editApp(a.vm, from, Object.fromEntries(keys.map((k) => [k, null])), uses));
  return `Disconnected ${from} from ${to}: removed ${keys.join(", ")} and restarted ${from}.`;
}
