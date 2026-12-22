#!/usr/bin/env node

import fs from "fs";
import path from "path";
import { Options } from "luaparse";
import { Minifier } from "./minifier";
import { buildMinifiedOutput, SourceMappingUrlStyle } from "./output";
import { createCliProgram } from "./cliOptions";
import { loadConfiguration } from "./config";
import { MinifierMode, resolveMinifierMode } from "./options";
import { CliProgress, progressEnabled } from "./cliProgress";
import {
  createConfiguration,
  DEFAULT_CONFIGURATION_FILE,
  SetupProfile,
} from "./setup";

const program = createCliProgram();

program.parse(process.argv);

const luaFiles = program.args;

const luaparseSetting: Partial<Options> = {
  locations: true,
  luaVersion: "5.3",
  ranges: true,
  scope: true,
};

type CliOptions = Omit<MinifierMode, "requiredWhitespace"> & {
  config?: string;
  init?: boolean;
  initStormworks?: boolean;
  neverRenameGlobal?: string[];
  neverRenameField?: string[];
  progress?: boolean;
  requiredWhitespace?: "space" | "lf";
  sourceMappingUrlStyle?: SourceMappingUrlStyle;
};

const {
  config: configPath,
  init,
  initStormworks,
  neverRenameGlobal,
  neverRenameField,
  progress: progressOption,
  requiredWhitespace,
  sourceMappingUrlStyle: cliSourceMappingUrlStyle,
  ...cliModeOptions
}: CliOptions = program.opts();
const cliMode: MinifierMode = cliModeOptions;
if (neverRenameGlobal !== undefined)
  cliMode.neverRenameGlobals = new Set(neverRenameGlobal);
if (neverRenameField !== undefined)
  cliMode.neverRenameFields = new Set(neverRenameField);
if (requiredWhitespace !== undefined)
  cliMode.requiredWhitespace = requiredWhitespace === "space" ? " " : "\n";

if (init || initStormworks) {
  initialize(
    initStormworks ? "stormworks" : "lua53",
    configPath ?? DEFAULT_CONFIGURATION_FILE,
  );
  process.exit();
}

const configuration = configPath
  ? loadConfiguration(configPath)
  : { mode: {} as MinifierMode };
const mode = resolveMinifierMode({
  config: configuration.mode,
  cli: cliMode,
  defaults: { requireWrapper: false, runtimeProfile: "stormworks" },
});
const sourceMappingUrlStyle: SourceMappingUrlStyle =
  cliSourceMappingUrlStyle ?? configuration.sourceMappingUrlStyle ?? "legacy";

luaFiles.forEach((fileName, fileIndex) => {
  const parsedFileName = path.parse(fileName);

  if (fs.existsSync(fileName)) {
    const progress = progressEnabled(progressOption, process.stderr)
      ? new CliProgress({
          fileName,
          fileIndex: fileIndex + 1,
          fileCount: luaFiles.length,
          output: process.stderr,
        })
      : undefined;
    const startedAt = performance.now();
    try {
      const map = new Minifier(
        fileName,
        luaparseSetting,
        mode,
        progress,
      ).parse();
      const minFileName = path.format({
        dir: parsedFileName.dir,
        name: parsedFileName.name + ".min",
        ext: ".lua",
      });
      const mapFileName = path.format({
        dir: parsedFileName.dir,
        name: parsedFileName.name,
        ext: parsedFileName.ext + ".map",
      });
      progress?.addSteps(1);
      progress?.startStep("Write Lua and source map files");
      const { code, map: mapJson } = buildMinifiedOutput(
        map,
        minFileName,
        mapFileName,
        { sourceMappingUrlStyle },
      );

      fs.writeFileSync(minFileName, code);
      fs.writeFileSync(mapFileName, mapJson);
      progress?.finish(
        [minFileName, mapFileName],
        performance.now() - startedAt,
      );
    } catch (error) {
      progress?.fail();
      throw error;
    }
  } else {
    console.error("No such file: " + fileName);
  }
});

/** 入力ファイルを調べて設定ファイルを作る。既にあるファイルは上書きしない。 */
function initialize(profile: SetupProfile, outputPath: string): void {
  if (luaFiles.length === 0)
    program.error(
      "error: creating a configuration file needs at least one Lua input file",
    );
  const missing = luaFiles.find((fileName) => !fs.existsSync(fileName));
  if (missing !== undefined) program.error(`error: No such file: ${missing}`);
  if (fs.existsSync(outputPath))
    program.error(
      `error: ${outputPath} already exists; remove it or choose another file with --config`,
    );
  const names = luaFiles.flatMap((fileName) => [
    ...new Minifier(fileName, luaparseSetting, cliMode).assignedGlobals(),
  ]);
  const configuration = createConfiguration(profile, program, names);
  fs.writeFileSync(
    outputPath,
    JSON.stringify(configuration, undefined, 2) + "\n",
    { flag: "wx" },
  );
  console.log(
    `Created ${outputPath} (runtime-profile: ${String(configuration["runtime-profile"])}).\n` +
      "never-rename-globals lists every global the program assigns. " +
      "Remove the names that may be shortened, and keep the names the game " +
      "or other programs use.",
  );
}
