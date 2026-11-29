const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  detectToolchains,
  detectSetupCommands,
  detectVerifyCommands,
  isSourceFile,
  diagnoseMissingTools,
  planToolInstall,
} = require("../toolchains.js");

const failed = (output, exitCode = 127) => ({ exitCode, output });

/** Build a throwaway repo from { "relative/path": "content" }. */
function repo(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "rt-toolchain-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  return root;
}

const linux = { platform: "linux" };
const windows = { platform: "win32" };

test("empty folder detects nothing", () => {
  const root = repo({});
  assert.deepEqual(detectToolchains(root), []);
  assert.deepEqual(detectSetupCommands(root), []);
  assert.deepEqual(detectVerifyCommands(root), { build: "", test: "", toolchain: "", label: "" });
});

test("JavaScript with npm scripts", () => {
  const root = repo({
    "package.json": JSON.stringify({ scripts: { build: "node build.js", test: "node --test" } }),
  });
  const verify = detectVerifyCommands(root, linux);
  assert.equal(verify.build, "npm run build");
  assert.equal(verify.test, "npm test");
  assert.deepEqual(detectSetupCommands(root, linux), ["npm install"]);
});

test("the npm init placeholder test script is not treated as a test", () => {
  const root = repo({
    "package.json": JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }),
  });
  assert.equal(detectVerifyCommands(root, linux).test, "");
});

test("TypeScript falls back to a type check and follows the lockfile's package manager", () => {
  const root = repo({
    "package.json": JSON.stringify({ devDependencies: { typescript: "^5" }, scripts: { test: "vitest run" } }),
    "tsconfig.json": "{}",
    "pnpm-lock.yaml": "",
  });
  const [node] = detectToolchains(root, linux);
  assert.equal(node.label, "TypeScript (pnpm)");
  assert.equal(node.build, "npx tsc --noEmit");
  assert.equal(node.test, "pnpm test");
  assert.deepEqual(node.setup, ["pnpm install"]);
});

test("Python uses pytest when tests exist and the right interpreter per platform", () => {
  const root = repo({ "requirements.txt": "pytest\n", "tests/test_a.py": "def test_a(): pass\n" });
  assert.equal(detectVerifyCommands(root, linux).test, "python3 -m pytest -q");
  assert.equal(detectVerifyCommands(root, windows).test, "python -m pytest -q");
  assert.deepEqual(detectSetupCommands(root, linux), ["python3 -m pip install -r requirements.txt"]);
});

test("Python with poetry runs through poetry", () => {
  const root = repo({ "pyproject.toml": "[tool.poetry]\nname='x'\n[tool.pytest.ini_options]\n" });
  assert.deepEqual(detectSetupCommands(root, linux), ["poetry install"]);
  assert.equal(detectVerifyCommands(root, linux).test, "poetry run pytest -q");
});

test("Java with Maven, using the wrapper when present", () => {
  const plain = repo({ "pom.xml": "<project/>" });
  assert.deepEqual(detectVerifyCommands(plain, linux), {
    build: "mvn -q -B -DskipTests compile",
    test: "mvn -q -B test",
    toolchain: "maven",
    label: "Java (Maven)",
  });
  const wrapped = repo({ "pom.xml": "<project/>", "mvnw": "#!/bin/sh\n" });
  assert.equal(detectVerifyCommands(wrapped, linux).test, "sh ./mvnw -q -B test");
  assert.equal(detectVerifyCommands(wrapped, windows).test, "mvnw.cmd -q -B test");
});

test("Kotlin with Gradle Kotlin DSL and wrapper", () => {
  const root = repo({
    "build.gradle.kts": 'plugins { kotlin("jvm") version "2.0.0" }',
    "gradlew": "#!/bin/sh\n",
    "src/main/kotlin/App.kt": "fun main() {}\n",
  });
  const linuxVerify = detectVerifyCommands(root, linux);
  assert.equal(linuxVerify.label, "Kotlin (Gradle)");
  assert.equal(linuxVerify.build, "sh ./gradlew build -x test --console=plain");
  assert.equal(linuxVerify.test, "sh ./gradlew test --console=plain");
  assert.equal(detectVerifyCommands(root, windows).test, "gradlew.bat test --console=plain");
});

test("Java with Groovy Gradle and no wrapper", () => {
  const root = repo({ "build.gradle": "plugins { id 'java' }", "src/main/java/App.java": "class App {}\n" });
  const verify = detectVerifyCommands(root, linux);
  assert.equal(verify.label, "Java (Gradle)");
  assert.equal(verify.test, "gradle test --console=plain");
});

test("C# solution in the root with a test project", () => {
  const root = repo({
    "App.sln": "",
    "src/App/App.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />",
    "tests/App.Tests/App.Tests.csproj": "<Project><PackageReference Include=\"Microsoft.NET.Test.Sdk\" /></Project>",
  });
  assert.deepEqual(detectVerifyCommands(root, linux), {
    build: "dotnet build --nologo",
    test: "dotnet test --nologo",
    toolchain: "dotnet",
    label: "C# (.NET)",
  });
  assert.deepEqual(detectSetupCommands(root, linux), ["dotnet restore"]);
});

test(".NET projects only in subfolders are named explicitly", () => {
  const root = repo({
    "src/App/App.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />",
    "tests/App.Tests/App.Tests.csproj": "<Project><PackageReference Include=\"xunit\" /></Project>",
  });
  const verify = detectVerifyCommands(root, linux);
  assert.equal(verify.build, "");
  assert.equal(verify.test, 'dotnet test "tests/App.Tests/App.Tests.csproj" --nologo');
});

test(".NET app without tests builds only", () => {
  const root = repo({ "App.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\" />" });
  const verify = detectVerifyCommands(root, linux);
  assert.equal(verify.build, "dotnet build --nologo");
  assert.equal(verify.test, "");
});

test("C++ with CMake enables ctest only when tests are declared", () => {
  const withTests = repo({ "CMakeLists.txt": "project(x)\nenable_testing()\nadd_test(NAME t COMMAND t)\n" });
  assert.deepEqual(detectVerifyCommands(withTests, linux), {
    build: "cmake -S . -B build && cmake --build build",
    test: "ctest --test-dir build --output-on-failure",
    toolchain: "cmake",
    label: "C/C++ (CMake)",
  });
  const noTests = repo({ "CMakeLists.txt": "project(x)\nadd_executable(x main.cpp)\n" });
  assert.equal(detectVerifyCommands(noTests, linux).test, "");
});

test("Makefile picks up a test or check target", () => {
  const root = repo({ "Makefile": "all:\n\tcc main.c\n\ncheck:\n\t./a.out\n" });
  assert.deepEqual(detectVerifyCommands(root, linux), {
    build: "make", test: "make check", toolchain: "make", label: "Make",
  });
});

test("Go and Rust", () => {
  const go = repo({ "go.mod": "module x\n" });
  assert.equal(detectVerifyCommands(go, linux).build, "go build ./...");
  assert.equal(detectVerifyCommands(go, linux).test, "go test ./...");
  assert.deepEqual(detectSetupCommands(go, linux), ["go mod download"]);

  const rust = repo({ "Cargo.toml": "[package]\nname='x'\n" });
  assert.equal(detectVerifyCommands(rust, linux).test, "cargo test");
});

test("other ecosystems: Swift, Dart, PHP, Ruby, Elixir, Scala, Zig", () => {
  assert.equal(detectVerifyCommands(repo({ "Package.swift": "", "Tests/x.swift": "" }), linux).test, "swift test");
  assert.equal(detectVerifyCommands(repo({ "pubspec.yaml": "name: x\n", "test/a_test.dart": "" }), linux).test, "dart test");
  assert.equal(
    detectVerifyCommands(repo({ "pubspec.yaml": "dependencies:\n  flutter:\n    sdk: flutter\n", "test/a_test.dart": "" }), linux).test,
    "flutter test"
  );
  assert.equal(
    detectVerifyCommands(repo({ "composer.json": JSON.stringify({ scripts: { test: "phpunit" } }) }), linux).test,
    "composer test"
  );
  assert.equal(detectVerifyCommands(repo({ "Gemfile": "", "spec/a_spec.rb": "" }), linux).test, "bundle exec rspec");
  assert.equal(detectVerifyCommands(repo({ "mix.exs": "" }), linux).test, "mix test");
  assert.equal(detectVerifyCommands(repo({ "build.sbt": "" }), linux).test, "sbt -batch test");
  assert.equal(detectVerifyCommands(repo({ "build.zig": "" }), linux).test, "zig build test");
});

test("more languages: Clojure, Erlang, OCaml, Crystal, Nim, Julia, D, Perl, R", () => {
  assert.equal(detectVerifyCommands(repo({ "deps.edn": "{:deps {}}" }), linux).test, "clojure -M:test");
  assert.equal(detectVerifyCommands(repo({ "project.clj": "(defproject x)" }), linux).test, "lein test");
  assert.equal(detectVerifyCommands(repo({ "rebar.config": "{deps, []}." }), linux).test, "rebar3 eunit");
  assert.equal(detectVerifyCommands(repo({ "dune-project": "(lang dune 3.0)" }), linux).build, "dune build");
  assert.equal(detectVerifyCommands(repo({ "shard.yml": "name: x\n", "spec/x_spec.cr": "" }), linux).test, "crystal spec");
  assert.equal(detectVerifyCommands(repo({ "x.nimble": "version = \"0.1\"\n", "tests/t.nim": "" }), linux).test, "nimble test -y");
  assert.equal(
    detectVerifyCommands(repo({ "Project.toml": "name = \"X\"\nuuid = \"abc\"\n[deps]\n", "test/runtests.jl": "" }), linux).test,
    'julia --project=. -e "using Pkg; Pkg.test()"'
  );
  assert.equal(detectVerifyCommands(repo({ "dub.json": "{\"name\":\"x\"}" }), linux).test, "dub test");
  assert.equal(detectVerifyCommands(repo({ "cpanfile": "requires 'Moose';\n", "t/basic.t": "" }), linux).test, "prove -l t");
  assert.deepEqual(detectSetupCommands(repo({ "cpanfile": "requires 'Moose';\n" }), linux), ["cpanm --installdeps ."]);
  const rPkg = repo({ "DESCRIPTION": "Package: mypkg\nVersion: 1.0\n", "tests/testthat/test-a.R": "" });
  assert.equal(detectToolchains(rPkg, linux)[0].label, "R (package)");
});

test("Julia's Project.toml is not mistaken for a generic TOML file", () => {
  // A TOML file that merely happens to be named Project.toml but has no Julia keys.
  const root = repo({ "Project.toml": "[something]\nkey = 1\n", "go.mod": "module x\n" });
  assert.equal(detectVerifyCommands(root, linux).toolchain, "go");
});

test("missing tools are read from the shell's own 'not found' messages", () => {
  assert.deepEqual(diagnoseMissingTools([failed("sh: 1: mvn: not found\n")]), ["mvn"]);
  assert.deepEqual(diagnoseMissingTools([failed("/bin/sh: 1: gradle: not found\n")]), ["gradle"]);
  assert.deepEqual(diagnoseMissingTools([failed("bash: line 1: dotnet: command not found\n")]), ["dotnet"]);
  assert.deepEqual(diagnoseMissingTools([failed("bash: cmake: command not found\n")]), ["cmake"]);
  assert.deepEqual(diagnoseMissingTools([failed("zsh: command not found: cargo\n")]), ["cargo"]);
  assert.deepEqual(
    diagnoseMissingTools([failed("'go' is not recognized as an internal or external command,\r\noperable program or batch file.\r\n", 1)]),
    ["go"]
  );
  assert.deepEqual(diagnoseMissingTools([failed("env: 'node': No such file or directory\n")]), ["node"]);
  // Several failures, each tool once, in order.
  assert.deepEqual(
    diagnoseMissingTools([failed("sh: 1: npm: not found"), failed("sh: 1: npm: not found\nsh: 1: tsc: not found")]),
    ["npm", "tsc"]
  );
});

test("missing tools are also recognised from compiler and runtime messages", () => {
  const cases = [
    ["CMake Error: No CMAKE_CXX_COMPILER could be found.", "g++"],
    ["error: linker `cc` not found", "gcc"],
    ['cgo: C compiler "gcc" not found: exec: "gcc": executable file not found in $PATH', "gcc"],
    ["CMake Error: CMake was unable to find a build program corresponding to \"Unix Makefiles\".", "make"],
    ["The JAVA_HOME environment variable is not defined correctly", "javac"],
    ["No compiler is provided in this environment. Perhaps you are running on a JRE rather than a JDK?", "javac"],
    ["/usr/bin/python3: No module named pytest", "pytest"],
    ["error: externally-managed-environment\n\n× This environment is externally managed", "python-venv"],
    ["The virtual environment was not created successfully because ensurepip is not available.", "python3-venv"],
  ];
  for (const [output, tool] of cases) {
    assert.ok(diagnoseMissingTools([failed(output, 1)]).includes(tool), `${tool} from: ${output}`);
  }
});

test("ordinary failures and successful commands are not mistaken for missing tools", () => {
  assert.deepEqual(diagnoseMissingTools([failed("AssertionError: expected 3 but got 4\n  at test/calc.test.js:4:5", 1)]), []);
  assert.deepEqual(diagnoseMissingTools([failed("src/App.java:12: error: cannot find symbol", 1)]), []);
  // A passing command that merely prints the phrase is ignored.
  assert.deepEqual(diagnoseMissingTools([{ exitCode: 0, output: "sh: 1: mvn: not found" }]), []);
  // Paths are not tool names.
  assert.deepEqual(diagnoseMissingTools([failed("sh: 1: ./gradlew: not found")]), []);
  assert.deepEqual(diagnoseMissingTools([]), []);
  assert.deepEqual(diagnoseMissingTools(null), []);
});

test("install plan on Debian: one apt-get call through non-prompting sudo", () => {
  const plan = planToolInstall(["mvn", "javac", "g++", "make"], { platform: "linux", hasApt: true });
  assert.deepEqual(plan.packages, ["maven", "default-jdk", "build-essential"]);
  assert.deepEqual(plan.commands, [
    "sudo -n apt-get update -qq",
    "sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y maven default-jdk build-essential",
  ]);
  assert.deepEqual(plan.manual, []);
  // Every privileged command uses `sudo -n`, so it can never stop to ask for a password.
  for (const command of plan.commands) assert.match(command, /^sudo -n /);
});

test("install plan: tools Debian does not package are reported for a person, not guessed", () => {
  const plan = planToolInstall(["dotnet", "zig", "totally-unknown-tool"], { platform: "linux", hasApt: true });
  assert.deepEqual(plan.commands, []);
  assert.deepEqual(plan.manual.map((m) => m.tool), ["dotnet", "zig", "totally-unknown-tool"]);
  assert.match(plan.manual[0].hint, /Microsoft/);
});

test("install plan: without apt nothing is run automatically", () => {
  const windows = planToolInstall(["mvn", "pnpm"], { platform: "win32" });
  assert.deepEqual(windows.commands, []);
  assert.deepEqual(windows.manual.map((m) => m.tool), ["mvn", "pnpm"]);
  const noApt = planToolInstall(["cmake"], { platform: "linux", hasApt: false });
  assert.deepEqual(noApt.commands, []);
  assert.equal(noApt.manual[0].tool, "cmake");
});

test("install plan: Python on Debian goes through a project virtual environment", () => {
  // pip refused a system-wide install: create a venv (no root needed).
  assert.deepEqual(planToolInstall(["python-venv"], { platform: "linux", hasApt: true }).commands, ["python3 -m venv .venv"]);
  // venv support itself is missing: install the package, then create the venv.
  assert.deepEqual(planToolInstall(["python3-venv"], { platform: "linux", hasApt: true }).commands, [
    "sudo -n apt-get update -qq",
    "sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y python3-venv",
    "python3 -m venv .venv",
  ]);
  // With a venv present, pytest is installed into it rather than system-wide.
  const root = repo({ ".venv/bin/python": "", "requirements.txt": "requests\n", "tests/test_a.py": "" });
  assert.deepEqual(planToolInstall(["pytest"], { platform: "linux", hasApt: true, root }).commands, [
    ".venv/bin/python -m pip install pytest",
  ]);
  // And detection then runs everything with the venv's interpreter.
  assert.deepEqual(detectSetupCommands(root, linux), [".venv/bin/python -m pip install -r requirements.txt"]);
  assert.equal(detectVerifyCommands(root, linux).test, ".venv/bin/python -m pytest -q");
});

test("install plan: pnpm and yarn come from npm", () => {
  const plan = planToolInstall(["npm", "pnpm"], { platform: "linux", hasApt: true });
  assert.deepEqual(plan.commands, [
    "sudo -n apt-get update -qq",
    "sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y npm",
    "sudo -n npm install -g pnpm",
  ]);
});

test("a manifest without build or test does not hide the next toolchain", () => {
  // package.json for tooling only, real project is Go.
  const root = repo({ "package.json": JSON.stringify({ devDependencies: { prettier: "^3" } }), "go.mod": "module x\n" });
  assert.equal(detectVerifyCommands(root, linux).toolchain, "go");
  assert.deepEqual(detectSetupCommands(root, linux), ["npm install", "go mod download"]);
});

test("a broken manifest does not stop detection", () => {
  const root = repo({ "package.json": "{ not json", "Cargo.toml": "" });
  assert.equal(detectVerifyCommands(root, linux).toolchain, "rust");
});

test("isSourceFile covers the common languages and skips lockfiles and binaries", () => {
  for (const name of [
    "App.java", "Main.kt", "build.gradle.kts", "index.ts", "view.tsx", "Program.cs", "App.csproj",
    "main.cpp", "util.hpp", "main.c", "main.go", "lib.rs", "app.py", "Makefile", "CMakeLists.txt",
    "go.mod", "pom.xml", "Cargo.toml", "main.swift", "app.dart", "index.php", "app.rb",
  ]) {
    assert.equal(isSourceFile(name), true, name);
  }
  for (const name of ["package-lock.json", "yarn.lock", "go.sum", "logo.png", "app.exe", "data.bin"]) {
    assert.equal(isSourceFile(name), false, name);
  }
});
