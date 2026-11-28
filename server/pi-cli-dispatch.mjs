import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Some Pi extensions use process.argv[1] as their child CLI entrypoint.
// In an embedded session that is this web server, not Pi's own CLI.
function isPiCliInvocation(args) {
  if (args[0] === "dev" || args[0] === "start") return false;
  const mode = args.indexOf("--mode");
  return mode >= 0 && ["json", "rpc", "text"].includes(args[mode + 1]);
}

function resolvePiCli(entry = fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))) {
  const packageRoot = path.dirname(path.dirname(entry));
  const manifest = JSON.parse(fs.readFileSync(path.join(packageRoot, "package.json"), "utf8"));
  const bin = typeof manifest.bin === "string" ? manifest.bin : manifest.bin?.pi;
  if (typeof bin !== "string" || !bin) throw new Error("The installed Pi SDK does not declare a pi CLI");
  const cli = path.resolve(packageRoot, bin);
  if (!fs.statSync(cli).isFile()) throw new Error("The installed Pi CLI entrypoint is not a file");
  return cli;
}

async function runPiCli(argv = process.argv, cli = resolvePiCli()) {
  // Run in this child, preserving stdio, cwd, exit status and process-group
  // cancellation. Nested extensions now also see the correct CLI entrypoint.
  argv[1] = cli;
  await import(pathToFileURL(cli).href);
}

function dispatchPiCli() {
  if (!isPiCliInvocation(process.argv.slice(2))) return false;
  void runPiCli().catch((error) => {
    console.error(`Unable to start Pi CLI: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
  return true;
}

export { isPiCliInvocation, resolvePiCli, runPiCli, dispatchPiCli };
