const { spawnSync } = require("node:child_process");

const tsc = require.resolve("typescript/bin/tsc");
const result = spawnSync(process.execPath, [tsc, "--noEmit", "--pretty", "false"], {
  encoding: "utf8",
  maxBuffer: 16 * 1024 * 1024,
});

const output = `${result.stdout || ""}${result.stderr || ""}`;
process.stdout.write(output);

const first = output.split(/\r?\n/).find((line) => /error TS\d+:/.test(line));
if (first) {
  const escaped = first
    .replace(/%/g, "%25")
    .replace(/\r/g, "%0D")
    .replace(/\n/g, "%0A");
  process.stdout.write(`::error::LINT_FIRST=${escaped}\n`);

  const match = first.match(/^(.+?)\((\d+),(\d+)\): error (TS\d+:.*)$/);
  if (match) {
    const [, file, line, column, message] = match;
    process.stdout.write(
      `::error file=${file},line=${line},col=${column}::${message.replace(/%/g, "%25")}\n`,
    );
  }
}

process.exit(result.status === null ? 1 : result.status);
