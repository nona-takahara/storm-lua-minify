import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

/** `out`と`trace`で観測し、値の型と順序を比べる。 */
const HARNESS = `
local function show(value)
  if math.type(value)=="float" then return string.format("float:%.17g",value) end
  return type(value)..":"..tostring(value)
end
local function run(source)
  local log={}
  local environment=setmetatable({},{__index=_G})
  environment._G=environment
  -- 前のプログラムが読み込んだモジュールを拾わないようにする。
  environment.package={loaded={}}
  function environment.out(...)
    local values=table.pack(...)
    for index=1,values.n do values[index]=show(values[index]) end
    log[#log+1]=table.concat(values,",",1,values.n)
  end
  function environment.trace(...) log[#log+1]="trace "..show((...)) return ... end
  local chunk,problem=load(source,"=program","t",environment)
  if not chunk then return "syntax error: "..problem end
  local steps=0
  local thread=coroutine.create(chunk)
  debug.sethook(thread,function() error("too many steps",0) end,"",20000000)
  local ok,failure=coroutine.resume(thread)
  if not ok then log[#log+1]="runtime error: "..tostring(failure) end
  return table.concat(log,"\\n")
end
`;

export interface ProgramPair {
  readonly label: string;
  readonly source: string;
  readonly output: string;
}

function longString(text: string): string {
  let level = "=";
  while (text.includes(`]${level}]`)) level += "=";
  return `[${level}[\n${text}]${level}]`;
}

/** 多数の組を1回のLua起動で実行し、観測結果が異なる組の一覧を返す。 */
export function findDifferences(pairs: readonly ProgramPair[]): string[] {
  const script =
    HARNESS +
    pairs
      .map(
        ({ source, output }, index) =>
          `do local expected,actual=run(${longString(source)}),run(${longString(output)})\n` +
          `if expected~=actual or expected:find("^syntax error") or expected:find("runtime error",1,true) then io.write("${String(index)}\\n",expected,"\\n--- output ---\\n",actual,"\\0") end end\n`,
      )
      .join("");
  const result = spawnSync(process.env.LUA53 ?? "lua5.3", ["-"], {
    input: script,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  return result.stdout
    .split("\0")
    .filter((entry) => entry !== "")
    .map((entry) => {
      const newline = entry.indexOf("\n");
      const pair = pairs[Number(entry.slice(0, newline))];
      return `${pair.label}\n${entry.slice(newline + 1)}\n--- source ---\n${pair.source}\n--- minified ---\n${pair.output}`;
    });
}
