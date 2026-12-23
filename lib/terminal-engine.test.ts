import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, mock, test } from "node:test";

// The real engine on a temporary folder. Only the native modules are replaced.
const base = mkdtempSync(path.join(tmpdir(), "edenmux-")) + "/";
const home = "file://" + base;
const local = (uri: string) => uri.replace(/^file:\/\//, "");
const fileSystem = {
  documentDirectory: home,
  EncodingType: { Base64: "base64", UTF8: "utf8" },
  getInfoAsync: async (uri: string) => {
    const info = await fs.stat(local(uri)).catch(() => null);
    return info ? { exists: true, isDirectory: info.isDirectory(), size: info.size, uri } : { exists: false };
  },
  readDirectoryAsync: (uri: string) => fs.readdir(local(uri)),
  makeDirectoryAsync: (uri: string) => fs.mkdir(local(uri), { recursive: true }),
  readAsStringAsync: (uri: string, o?: { encoding: BufferEncoding }) => fs.readFile(local(uri), o?.encoding ?? "utf8"),
  writeAsStringAsync: (uri: string, text: string) => fs.writeFile(local(uri), text),
  deleteAsync: (uri: string) => fs.rm(local(uri), { recursive: true, force: true }),
  copyAsync: ({ from, to }: { from: string; to: string }) => fs.cp(local(from), local(to), { recursive: true }),
  moveAsync: ({ from, to }: { from: string; to: string }) => fs.rename(local(from), local(to)),
};
mock.module("expo-file-system/legacy", { namedExports: fileSystem });
mock.module("expo-clipboard", { namedExports: { setStringAsync: async () => {}, getStringAsync: async () => "" } });
mock.module("react-native", { namedExports: { Platform: { OS: "ios" } } });
mock.module("expo-crypto", { namedExports: {
  CryptoDigestAlgorithm: { MD5: "md5", SHA256: "sha256" },
  digest: async (algorithm: string, bytes: Uint8Array) => createHash(algorithm).update(bytes).digest(),
} });

type Engine = typeof import("./terminal-engine");
let engine: Engine;
let session: ReturnType<Engine["createSession"]>;

before(async () => { engine = await import("./terminal-engine"); });
beforeEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
  await fs.mkdir(base, { recursive: true });
  session = engine.createSession("test");
});
after(() => fs.rm(base, { recursive: true, force: true }));

/** Runs commands in order in one session and returns the last one's lines. */
async function run(...commands: string[]) {
  let lines: { type: string; content: string }[] = [];
  for (const command of commands) {
    const r = await engine.executeCommand(command, session);
    session = { ...session, cwd: r.newCwd, env: r.newEnv, aliases: r.newAliases, installedPackages: r.newInstalledPackages };
    lines = r.lines.map(({ type, content }) => ({ type, content }));
  }
  return lines;
}
const out = async (...commands: string[]) => (await run(...commands)).filter((l) => l.type === "output").map((l) => l.content);
const err = async (...commands: string[]) => (await run(...commands)).filter((l) => l.type === "error").map((l) => l.content).join("\n");
const write = (name: string, text: string) => fs.writeFile(base + name, text);
const readBack = (name: string) => fs.readFile(base + name, "utf8");

test("the home folder can't be deleted, moved or left", async () => {
  await write("keep.txt", "x");
  for (const command of ["rm -rf ~", "rm -rf /", "rm -rf ~/..", "rm -rf .", "rmdir ~", "mv ~ elsewhere"]) {
    assert.match(await err(command), /home directory/, command);
  }
  assert.equal(await readBack("keep.txt"), "x");
  await run("cd ~/../../..");
  assert.equal(session.cwd, home);
});

test("rm needs -r for a folder, and leaves a deleted current folder", async () => {
  assert.match(await err("mkdir a", "rm a"), /use rm -r/);
  assert.ok(existsSync(base + "a"));
  await run("cd a", "rm -r ~/a");
  assert.ok(!existsSync(base + "a"));
  assert.equal(session.cwd, home);
});

test("mv and cp into a folder keep what is in it", async () => {
  await run("mkdir docs", "echo old > docs/old.txt", "echo new > new.txt", "cp new.txt docs", "mv new.txt docs/moved.txt");
  assert.deepEqual((await fs.readdir(base + "docs")).sort(), ["moved.txt", "new.txt", "old.txt"]);
  assert.match(await err("cp docs/old.txt docs/old.txt"), /same/);
  assert.equal(await readBack("docs/old.txt"), "old\n");
  assert.match(await err("mv docs docs/inner"), /inside the other/);
});

test("pipes and redirects ignore quoted characters", async () => {
  assert.deepEqual(await out('echo "a | b > c"'), ["a | b > c"]);
  assert.deepEqual(await out('echo "x|y" | cat | wc -l'), ["  1"]);
  assert.deepEqual(await fs.readdir(base), []);
});

test("any command can be redirected, and errors stay on screen", async () => {
  await write("n.txt", "b\na\n");
  await run("sort n.txt > s.txt", "echo c >> s.txt");
  assert.equal(await readBack("s.txt"), "a\nb\nc\n");
  assert.match(await err("cat missing | wc -l"), /missing: No such file/);
  assert.match(await err("echo hi >"), /file name is missing/);
  assert.match(await err("echo hi > ."), /Is a directory/);
  assert.equal(await err("cat missing 2> /dev/null"), "");
});

test("odd input gives an error, never a crash or a hang", async () => {
  assert.match(await err('""'), /command not found/);
  assert.match(await err("ls |"), /command is missing/);
  assert.match(await err("fold -w 0 x"), /invalid number/);
  assert.match(await err("head -n abc x"), /invalid number/);
  assert.match(await err("seq abc"), /Usage/);
  assert.match(await err("cut -f1"), /missing operand/);
  assert.deepEqual(await out("alias loop='loop | cat'", "echo ok"), ["ok"]);
  assert.match(await err("loop"), /loop: command not found/);
});

test("options work before and after the file name", async () => {
  await write("f.txt", "one\ntwo\ntwo\nThree\n");
  assert.deepEqual(await out("wc -l f.txt"), ["  4 f.txt"]);
  assert.deepEqual(await out("grep -i three f.txt"), ["Three"]);
  assert.deepEqual(await out("grep -c two f.txt"), ["2"]);
  assert.deepEqual(await out("uniq -c f.txt"), ["      1 one", "      2 two", "      1 Three"]);
  assert.deepEqual(await out("head -2 f.txt"), ["one", "two"]);
  assert.deepEqual(await out("tail -n1 f.txt"), ["Three"]);
  await run("echo more | tee -a f.txt");
  assert.equal(await readBack("f.txt"), "one\ntwo\ntwo\nThree\nmore\n");
});

test("tr, cut, base64 and xargs", async () => {
  assert.deepEqual(await out("echo abba | tr ab ba"), ["baab"]);
  assert.deepEqual(await out("echo hello | tr a-z A-Z"), ["HELLO"]);
  assert.deepEqual(await out("echo a,b,c,d | cut -d, -f2-3"), ["b,c"]);
  assert.deepEqual(await out("echo 'café 🌿' | base64 | base64 -d"), ["café 🌿"]);
  assert.deepEqual(await out("echo 'a.txt b.txt' | xargs touch", "ls"), ["a.txt  b.txt"]);
});

test("checksums are real", async () => {
  await write("h.txt", "hello\n");
  assert.deepEqual(await out("sha256sum h.txt"), ["5891b5b522d5df086d0ff0b110fbd9d21bb4fc7163af34d08286a2e846f6be03  h.txt"]);
  assert.deepEqual(await out("md5sum h.txt"), ["b1946ac92492d2347c6235b4d2611184  h.txt"]);
});

test("find takes a folder and -name", async () => {
  await run("mkdir -p p/q", "touch p/q/a.txt p/b.md");
  assert.deepEqual(await out("find . -name '*.txt'"), ["~/p/q/a.txt"]);
  assert.deepEqual(await out("find p -type d"), ["~/p/q"]);
  assert.deepEqual(await out("find b.md"), ["~/p/b.md"]);
});

test("cd - goes back, and git and curl read their own arguments", async () => {
  await run("mkdir a b", "cd a", "cd ../b", "cd -");
  assert.equal(session.cwd, home + "a/");
  session.installedPackages = { git: "1", curl: "1" };
  assert.match(await err("git"), /usage: git/);
  assert.match((await run("git push"))[0].content, /'push'/);
  assert.match((await run("curl https://x.y"))[0].content, /connect to https:\/\/x\.y/);
});

test("a folder saved before an app update is found again", () => {
  assert.equal(engine.rebaseHomePath("file:///old/Documents/projects"), home + "projects/");
  assert.equal(engine.rebaseHomePath(home + "projects"), home + "projects/");
  assert.equal(engine.rebaseHomePath("file:///nowhere"), home);
});
