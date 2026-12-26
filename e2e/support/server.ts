import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer as createNetServer, type Server, type Socket } from "node:net";
import { join, resolve } from "node:path";

/**
 * A server of this repository in development mode, for hub-real.spec.ts. It gets
 * none of this process's variables but the ones named here: its home is the
 * given empty folder, so it finds no conversations, settings or credentials,
 * and Next, which saves its environment in the build folder, saves none either.
 */
export function createServer({ script, port, home, env }: { script: string; port: number; home: string; env: Record<string, string> }) {
  // Without the folder of this Node, where agent CLIs may be installed too. Next's build needs `node` by name.
  const bin = join(home, "bin");
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, "node"));
  let child: ChildProcess;
  let output = "";
  /** Resolves once the server has printed `text` after this call. */
  const said = (server: ChildProcess, text: string) => new Promise<void>((done, failed) => {
    const from = output.length;
    for (const stream of [server.stdout!, server.stderr!]) stream.on("data", () => { if (output.slice(from).includes(text)) done(); });
    server.once("exit", (code) => failed(new Error(`${script} ended with ${code}\n${output}`)));
  });
  return {
    url: `http://127.0.0.1:${port}`,
    output: () => output,
    async start() {
      child = spawn(process.execPath, ["--require", resolve("e2e/support/shift-clock.cjs"), ...(script === "server/hub/hub-server.cjs" ? ["--require", resolve("server/hub/fixtures/listeners.cjs")] : []), resolve(script), "dev", "-H", "127.0.0.1", "-p", String(port)], {
        env: {
          HOME: home, PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, SHELL: "/bin/sh", LANG: "en_US.UTF-8",
          NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_DISABLE_AGENTATION: "1", PI_OFFLINE: "1", PI_WEB_E2E: "1", ...env,
        } as Record<string, string> as NodeJS.ProcessEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => { output += chunk; });
      await said(child, "Ready on");
    },
    async stop() {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const ended = new Promise((done) => child.once("exit", done));
      child.kill("SIGTERM");
      await ended;
    },
    /** Moves the server's clock 25 hours ahead (shift-clock.cjs). */
    async dayLater() {
      const moved = said(child, "Clock moved");
      child.kill("SIGUSR2");
      await moved;
    },
  };
}

/** The network between the hub and the server on `target`: passes everything on, until it is cut. */
export function createRelay(port: number, target: number) {
  const sockets = new Set<Socket>();
  let server: Server | null = null;
  return {
    async join() {
      const listening = server = createNetServer((from) => {
        const to = connect(target, "127.0.0.1");
        for (const [socket, other] of [[from, to], [to, from]]) {
          sockets.add(socket);
          socket.on("error", () => {}).once("close", () => { sockets.delete(socket); other.destroy(); });
          socket.pipe(other);
        }
      });
      await new Promise<void>((done) => { listening.listen(port, "127.0.0.1", done); });
    },
    async cut() {
      const listening = server;
      server = null;
      const ended = new Promise((done) => { if (listening) listening.close(done); else done(null); });
      for (const socket of sockets) socket.destroy();
      await ended;
    },
  };
}

/** A Git repository whose first commit is pushed to a remote, which is a folder next to it. */
export function createRepository(folder: string) {
  const remote = `${folder}-remote.git`;
  // Without the settings of whoever runs the test, such as hooks or signing.
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const run = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", env }).trim();
  const git = (...args: string[]) => run("-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args);
  run("init", "-q", "--bare", "-b", "main", remote);
  run("init", "-q", "-b", "main", folder);
  writeFileSync(join(folder, "notes.txt"), "first\n");
  git("add", ".");
  git("commit", "-q", "-m", "first");
  git("remote", "add", "origin", remote);
  git("push", "-q", "-u", "origin", "main");
  return { git, remoteHead: () => run("-C", remote, "rev-parse", "main") };
}
