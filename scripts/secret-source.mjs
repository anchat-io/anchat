/**
 * secret-source — reads the values a script was pointed at
 * (secret-source-lib.cjs says which source, and how a file reads). A file must
 * lie outside this repository; an Infisical environment is read with the
 * Infisical CLI, from the folder of the reader asked for. Nothing here prints
 * a value: refusals name the source and what is wrong with it.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import lib from "./secret-source-lib.cjs";
import secretsLib from "./infisical-lib.cjs";

/** The source the command line names, or exit 2 naming both options. */
export function requireSource(argv, tag) {
  try {
    return lib.parseSource(argv, process.env);
  } catch (err) {
    console.error(`[${tag}] ${err.message} — refusing`);
    process.exit(2);
  }
}

/** How the source is named in what the script prints (never a value). */
export function sourceLabel(source, reader) {
  return source.kind === "file"
    ? source.path
    : `Infisical ${source.env}${lib.INFISICAL_FOLDERS[reader]}`;
}

/**
 * The values of `reader` ("functions", "app" or "android") in `source`, as a
 * Map; exit 2 naming why when they cannot be read.
 */
export function readSource(source, reader, root, tag) {
  const refuse = why => {
    console.error(`[${tag}] ${why} — refusing`);
    process.exit(2);
  };
  if (source.kind === "file") {
    let path;
    try {
      path = realpathSync(source.path);
    } catch (err) {
      refuse(`${source.path} cannot be read: ${err.code ?? err.message}`);
    }
    if (lib.isInside(realpathSync(root), path)) {
      refuse(`${source.path} is inside the repository: keep the secrets file outside it`);
    }
    try {
      return lib.parseDotenv(readFileSync(path, "utf8"));
    } catch (err) {
      refuse(`${source.path}: ${err.message}`);
    }
  }
  let exported;
  try {
    exported = execFileSync(
      "infisical",
      [
        "export",
        `--env=${source.env}`,
        `--path=${lib.INFISICAL_FOLDERS[reader]}`,
        "--format=json",
        `--projectId=${source.project}`,
      ],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    // stderr only: it names what went wrong, never a value.
    refuse(`infisical export failed: ${String(err.stderr ?? err.message).trim()}`);
  }
  try {
    return secretsLib.parseExport(exported);
  } catch (err) {
    refuse(err.message);
  }
}
