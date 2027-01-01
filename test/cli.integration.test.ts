import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, test } from "vitest";
import { parseConfiguration } from "../src/config";
import { setupProfiles } from "../src/setup";
import { createTemporaryLuaProject } from "./lib/minifierHarness";
import { expectLuaProjectOutput } from "./lib/luaProjectAssertions";

const repository = path.resolve(__dirname, "..");
const cli = path.join(repository, "dist", "cli.js");

beforeAll(() => {
  // Exercise the real entry point, including a clean checkout without dist.
  execFileSync("pnpm", ["run", "build"], {
    cwd: repository,
    stdio: "pipe",
    timeout: 60_000,
  });
}, 60_000);

function runCli(directory: string, args: string[]) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd: directory,
    encoding: "utf8",
    timeout: 4_000,
  });
  if (result.error) throw result.error;
  return result;
}

describe("CLI configuration and output contract", () => {
  test.each([
    { flag: "--help", expected: /--config/ },
    { flag: "--version", expected: /^\d+\.\d+\.\d+\s*$/ },
  ])("supports $flag without input files", ({ flag, expected }) => {
    const project = createTemporaryLuaProject({});
    const result = runCli(project.directory, [flag]);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(expected);
    expect(result.stderr).toBe("");
    expect(fs.readdirSync(project.directory)).toEqual([]);
  });

  test.each([
    {
      name: "config-only settings with implicit non-TTY progress",
      configRename: false,
      args: [],
      renamed: false,
      progress: false,
      whitespace: "lf",
      mapStyle: "line",
    },
    {
      name: "CLI parent enables a disabled config leaf and forces progress",
      configRename: false,
      args: [
        "--identifier-optimizations",
        "--required-whitespace",
        "space",
        "--progress",
      ],
      renamed: true,
      progress: true,
      whitespace: "space",
      mapStyle: "line",
    },
    {
      name: "CLI parent disables an enabled config leaf and suppresses progress",
      configRename: true,
      args: [
        "--no-identifier-optimizations",
        "--required-whitespace",
        "space",
        "--source-mapping-url-style",
        "legacy",
        "--no-progress",
      ],
      renamed: false,
      progress: false,
      whitespace: "space",
      mapStyle: "legacy",
    },
  ])(
    "$name",
    ({ configRename, args, renamed, progress, whitespace, mapStyle }) => {
      const project = createTemporaryLuaProject({
        "main.lua": "local descriptive=40 return descriptive+2",
        "second.lua": "local descriptive=40 return descriptive+3",
        "settings file.json": JSON.stringify({
          optimizations: false,
          "local-renaming": configRename,
          "runtime-profile": "lua53",
          "required-whitespace": "lf",
          "source-mapping-url-style": "line",
        }),
      });
      const result = runCli(project.directory, [
        "--config",
        "settings file.json",
        ...args,
        "main.lua",
        "second.lua",
      ]);
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("");
      if (progress) {
        expect(result.stderr.trim()).not.toBe("");
        expect(result.stderr).not.toContain("\r");
        expect(result.stderr).not.toContain("\x1b");
      } else expect(result.stderr).toBe("");

      for (const [name, value] of [
        ["main", 42],
        ["second", 43],
      ] as const) {
        const code = fs.readFileSync(
          path.join(project.directory, `${name}.min.lua`),
          "utf8",
        );
        expect(code.includes("descriptive")).toBe(!renamed);
        expect(code.startsWith("local\n")).toBe(whitespace === "lf");
        const marker = `//# sourceMappingURL=${name}.lua.map`;
        expect(
          code.endsWith(
            mapStyle === "line" ? `-- ${marker}\n` : `${marker}\n]]`,
          ),
        ).toBe(true);
        expect(
          JSON.parse(
            fs.readFileSync(
              path.join(project.directory, `${name}.lua.map`),
              "utf8",
            ),
          ),
        ).toMatchObject({
          file: `${name}.min.lua`,
          sources: [`${name}.lua`],
        });
        expectLuaProjectOutput(
          {
            ...project,
            entryFilePath: path.join(project.directory, `${name}.lua`),
            code,
          },
          `true\t${String(value)}\n`,
        );
      }
    },
  );

  test.each([
    ["unknown option", '{"localRenaming":true}'],
    ["invalid boolean", '{"function-inlining":"yes"}'],
    ["invalid JSON", "{"],
  ])("rejects %s before writing artifacts", (_name, configuration) => {
    const project = createTemporaryLuaProject({
      "main.lua": "return 42",
      "settings.json": configuration,
    });
    const result = runCli(project.directory, [
      "--config",
      "settings.json",
      "main.lua",
    ]);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).not.toBe("");
    expect(fs.existsSync(path.join(project.directory, "main.min.lua"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(project.directory, "main.lua.map"))).toBe(
      false,
    );
  });

  test("reports compilation failure on stderr without artifacts", () => {
    const project = createTemporaryLuaProject({ "main.lua": "local =" });
    const result = runCli(project.directory, ["--progress", "main.lua"]);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr.trim()).not.toBe("");
    expect(fs.existsSync(path.join(project.directory, "main.min.lua"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(project.directory, "main.lua.map"))).toBe(
      false,
    );
  });
});

describe("creating a configuration file", () => {
  const files = {
    "main.lua": `
      require("helper")
      g_savedata={count=0}
      function onTick()longHelperName()longHelperName()print(g_savedata.count)end
      onTick()`,
    "helper.lua":
      "function longHelperName()longCounter=(longCounter or 0)+1 end",
  };
  const readConfiguration = (directory: string, name: string) =>
    JSON.parse(fs.readFileSync(path.join(directory, name), "utf8")) as Record<
      string,
      unknown
    >;

  test("lists every assigned global and changes no name until one is removed", () => {
    const project = createTemporaryLuaProject(files);
    const result = runCli(project.directory, ["--init-stormworks", "main.lua"]);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
    expect(fs.existsSync(path.join(project.directory, "main.min.lua"))).toBe(
      false,
    );
    const name = "storm-lua-minify.json";
    const configuration = readConfiguration(project.directory, name);
    const gameNames = setupProfiles.stormworks["never-rename-globals"];
    expect(gameNames).toEqual(
      expect.arrayContaining(["g_savedata", "httpReply", "onDraw", "onTick"]),
    );
    expect(configuration).toEqual({
      ...setupProfiles.stormworks,
      "never-rename-globals": [...gameNames, "longCounter", "longHelperName"],
    });

    const minify = () => {
      const { status } = runCli(project.directory, [
        "--config",
        name,
        "main.lua",
      ]);
      expect(status).toBe(0);
      return fs.readFileSync(
        path.join(project.directory, "main.min.lua"),
        "utf8",
      );
    };
    const untouched = minify();
    expect(untouched).toContain("longCounter");
    expect(untouched).toContain("onTick");
    fs.writeFileSync(
      path.join(project.directory, name),
      JSON.stringify({
        ...configuration,
        "never-rename-globals": gameNames,
      }),
    );
    const shortened = minify();
    expect(shortened).not.toContain("longCounter");
    expect(shortened).toContain("onTick");
    expect(shortened).toContain("g_savedata");
  });

  test("keeps the other options given on the command line", () => {
    const project = createTemporaryLuaProject(files);
    const result = runCli(project.directory, [
      ...["--init-stormworks", "--config", "custom.json", "-m", "--progress"],
      ...["--runtime-profile", "lua53", "--required-whitespace", "lf"],
      ...["--no-function-inlining", "--source-mapping-url-style", "strict"],
      ...["--never-rename-global", "shared", "--never-rename-field", "own"],
      "main.lua",
    ]);
    expect(result.status).toBe(0);
    expect(readConfiguration(project.directory, "custom.json")).toEqual({
      "runtime-profile": "lua53",
      "required-whitespace": "lf",
      "global-renaming": true,
      "require-wrapper": true,
      "function-inlining": false,
      "source-mapping-url-style": "strict",
      "never-rename-fields": [
        ...new Set([...setupProfiles.stormworks["never-rename-fields"], "own"]),
      ],
      "never-rename-globals": [
        ...setupProfiles.stormworks["never-rename-globals"],
        "shared",
        "longCounter",
        "longHelperName",
      ],
    });
    expect(
      runCli(project.directory, ["--config", "custom.json", "main.lua"]).status,
    ).toBe(0);
  });

  test("targets plain Lua with --init", () => {
    const project = createTemporaryLuaProject(files);
    expect(runCli(project.directory, ["--init", "main.lua"]).status).toBe(0);
    expect(
      readConfiguration(project.directory, "storm-lua-minify.json"),
    ).toMatchObject({ "runtime-profile": "lua53", "global-renaming": true });
  });

  test.each(Object.entries(setupProfiles))(
    "has a valid template for %s",
    (name, template) => {
      expect(parseConfiguration(template).mode.runtimeProfile).toBe(name);
    },
  );

  test("combines the names of every input file", () => {
    const project = createTemporaryLuaProject({
      "one.lua": "first=1 shared=1",
      "two.lua": "second=2 shared=2",
    });
    runCli(project.directory, ["--init", "one.lua", "two.lua"]);
    expect(
      readConfiguration(project.directory, "storm-lua-minify.json")[
        "never-rename-globals"
      ],
    ).toEqual(["first", "second", "shared"]);
  });

  test.each([
    ["an existing file", ["main.lua"], { "storm-lua-minify.json": "keep" }],
    ["both targets", ["--init-stormworks", "main.lua"], {}],
    ["no input files", [], {}],
    ["a missing input file", ["main.lua", "missing.lua"], {}],
    ["invalid Lua", ["broken.lua"], { "broken.lua": "local =" }],
  ])("writes nothing for %s", (_name, args, extra) => {
    const project = createTemporaryLuaProject({ ...files, ...extra });
    const before = fs.readdirSync(project.directory);
    const result = runCli(project.directory, ["--init", ...args]);
    expect(result.status).not.toBe(0);
    expect(result.stderr.trim()).not.toBe("");
    expect(fs.readdirSync(project.directory)).toEqual(before);
    if ("storm-lua-minify.json" in extra)
      expect(
        fs.readFileSync(
          path.join(project.directory, "storm-lua-minify.json"),
          "utf8",
        ),
      ).toBe("keep");
  });
});

test.each([
  ["option", ["--source-mapping-url-style", "none"], "line"],
  ["configuration file", [], "none"],
])("omits sourceMappingURL when none is set by %s", (_, args, configured) => {
  const project = createTemporaryLuaProject({
    "main.lua": "print(42)",
    "settings.json": JSON.stringify({ "source-mapping-url-style": configured }),
  });
  const result = runCli(project.directory, [
    ...["--config", "settings.json", "--no-progress"],
    ...args,
    "main.lua",
  ]);
  expect(result.status, result.stderr).toBe(0);
  const read = (name: string) =>
    fs.readFileSync(path.join(project.directory, name), "utf8");
  expect(read("main.min.lua")).toBe("print(42)");
  expect(JSON.parse(read("main.lua.map"))).toMatchObject({
    file: "main.min.lua",
  });
});
