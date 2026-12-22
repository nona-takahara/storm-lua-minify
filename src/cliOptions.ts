import { Command, Option } from "commander";
import { optimizationOptionDefinitions } from "./options";
import { SOURCE_MAPPING_URL_STYLES } from "./output";

function addBooleanSwitch(
  command: Command,
  name: string,
  description: string,
  shortName?: string,
): void {
  command.addOption(
    new Option(
      shortName ? `${shortName}, --${name}` : `--${name}`,
      description,
    ).default(undefined),
  );
  command.addOption(
    new Option(`--no-${name}`, `Disable ${description.toLowerCase()}`).default(
      undefined,
    ),
  );
}

/** Build the v1 CLI surface without materializing inherited defaults. */
export function createCliProgram(): Command {
  const command = new Command()
    .version("0.11.0")
    .description("A Lua minifier also outputs source map")
    .argument("[files...]", "Lua input files")
    .option(
      "--config <path>",
      "JSON configuration file (with --init or --init-stormworks, the file to create)",
    )
    .option(
      "--init",
      "Create a configuration file for plain Lua 5.3 instead of minifying; it protects every global the input files assign",
    )
    .addOption(
      new Option(
        "--init-stormworks",
        "Same as --init, for Stormworks",
      ).conflicts("init"),
    )
    .addOption(
      new Option("--runtime-profile <profile>", "Target runtime semantics")
        .choices(["stormworks", "lua53"])
        .default(undefined),
    )
    .addOption(
      new Option(
        "--required-whitespace <style>",
        "Required token separator style",
      )
        .choices(["space", "lf"])
        .default(undefined),
    )
    .addOption(
      new Option(
        "--never-rename-global <name>",
        "Global name that must remain externally visible (repeatable)",
      ).argParser((name: string, names?: string[]) => [...(names ?? []), name]),
    )
    .addOption(
      new Option(
        "--never-rename-field <name>",
        "Field name that must remain externally visible (repeatable)",
      ).argParser((name: string, names?: string[]) => [...(names ?? []), name]),
    )
    .addOption(
      new Option(
        "--source-mapping-url-style <style>",
        "sourceMappingURL output style (none omits it)",
      )
        .choices(SOURCE_MAPPING_URL_STYLES)
        .default(undefined),
    );

  addBooleanSwitch(command, "progress", "Show compilation progress");

  addBooleanSwitch(
    command,
    "require-wrapper",
    "Expand require through a generated function wrapper",
    "-m",
  );
  optimizationOptionDefinitions.forEach((definition) => {
    addBooleanSwitch(command, definition.name, `Enable ${definition.name}`);
  });
  addBooleanSwitch(
    command,
    "allow-introspection-changes",
    "Allow changes observable through debug introspection",
  );
  addBooleanSwitch(
    command,
    "allow-observable-table-read-changes",
    "Allow table reads to cross writes that may change their values",
  );
  addBooleanSwitch(
    command,
    "assume-annotations",
    "Trust supported EmmyLua annotations as optimizer facts",
  );
  addBooleanSwitch(
    command,
    "assume-closed-field-names",
    "Assume every field name the program defines is private to the linked program",
  );
  addBooleanSwitch(
    command,
    "hoist-preserved-comments",
    "Move --# comments to the top of the output",
  );
  addBooleanSwitch(
    command,
    "collect-optimization-diagnostics",
    "Collect optimizer decision diagnostics",
  );
  return command;
}
