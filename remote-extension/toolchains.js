/*
 * Toolchain detection for the friend PC.
 *
 * Given a repository root, work out which language toolchains are present and
 * how to install dependencies, build, and test. No VS Code dependency, so this
 * module is unit-testable with plain Node.
 *
 * Covered: JavaScript / TypeScript (npm, pnpm, yarn, bun), Deno, Python
 * (pip, poetry, uv, pipenv), Java / Kotlin / Scala (Maven, Gradle, sbt),
 * C# / F# / VB (.NET), Go, Rust, C / C++ (CMake, Meson, Make), Swift,
 * Dart / Flutter, PHP, Ruby, Elixir, Haskell, Zig.
 */

const fs = require("fs");
const path = require("path");

/** Directories that never hold source worth reading or scanning. */
const IGNORE_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "coverage", ".vscode", ".idea",
  ".gradle", ".next", ".nuxt", "target", "bin", "obj", "out", "vendor",
  "venv", ".venv", "__pycache__", ".pytest_cache", ".mypy_cache", ".tox",
  "Pods", "DerivedData", ".dart_tool", "_build", "deps", ".zig-cache", "zig-out",
  "cmake-build-debug", "cmake-build-release", ".stack-work", "dist-newstyle",
]);

const SOURCE_EXTENSIONS = new Set([
  // JavaScript / TypeScript / web
  "js", "cjs", "mjs", "jsx", "ts", "mts", "cts", "tsx", "vue", "svelte",
  "html", "css", "scss", "less", "json", "jsonc",
  // JVM
  "java", "kt", "kts", "scala", "groovy", "gradle",
  // .NET
  "cs", "fs", "vb", "csproj", "fsproj", "vbproj", "sln", "props", "targets", "razor",
  // C / C++ / Objective-C
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "hxx", "m", "mm", "cmake",
  // Other languages
  "py", "pyi", "go", "rs", "swift", "dart", "php", "rb", "ex", "exs", "erl",
  "hs", "lua", "pl", "pm", "r", "jl", "zig", "nim", "nimble",
  "clj", "cljs", "cljc", "edn", "cr", "ml", "mli", "d", "sdl",
  // Scripts, data, config, docs
  "sh", "bash", "ps1", "bat", "cmd", "sql", "proto", "graphql", "tf",
  "xml", "yml", "yaml", "toml", "ini", "cfg", "properties", "md", "txt",
]);

/** Files with no useful extension that still matter to a build. */
const SOURCE_NAMES = new Set([
  "Makefile", "makefile", "GNUmakefile", "Dockerfile", "Gemfile", "Rakefile",
  "Pipfile", "Podfile", "Jenkinsfile", "go.mod", ".env.example",
  "cpanfile", "Makefile.PL", "Build.PL", "DESCRIPTION", "dune-project", "dune",
]);

/** Generated lockfiles: large, noisy, and never edited by hand. */
const SKIP_NAMES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "composer.lock",
  "Cargo.lock", "poetry.lock", "uv.lock", "go.sum", "Gemfile.lock",
  "packages.lock.json", "Pipfile.lock", "pubspec.lock", "mix.lock",
]);

function isSourceFile(name) {
  if (SKIP_NAMES.has(name)) return false;
  if (SOURCE_NAMES.has(name)) return true;
  const ext = path.extname(name).slice(1).toLowerCase();
  return SOURCE_EXTENSIONS.has(ext);
}

/** Breadth-first search for files matching `predicate`, as posix-relative paths. */
function findFiles(root, predicate, maxDepth = 3, limit = 60) {
  const out = [];
  let level = [""];
  for (let depth = 0; depth <= maxDepth && level.length && out.length < limit; depth++) {
    const next = [];
    for (const rel of level) {
      let entries = [];
      try {
        entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
      } catch (_) {
        continue;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const child = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (IGNORE_DIRS.has(entry.name) || entry.name.startsWith(".")) continue;
          next.push(child);
        } else if (predicate(entry.name, child)) {
          out.push(child);
          if (out.length >= limit) return out;
        }
      }
    }
    level = next;
  }
  return out;
}

function makeContext(root, platform) {
  const abs = (rel) => path.join(root, rel);
  const text = (rel) => {
    try {
      return fs.readFileSync(abs(rel), "utf8").replace(/^﻿/, "");
    } catch (_) {
      return "";
    }
  };
  let rootFiles = [];
  try {
    rootFiles = fs.readdirSync(root);
  } catch (_) { /* missing root: nothing detected */ }
  return {
    root,
    win: platform === "win32",
    rootFiles,
    has: (rel) => {
      try {
        return fs.existsSync(abs(rel));
      } catch (_) {
        return false;
      }
    },
    text,
    json: (rel) => {
      try {
        return JSON.parse(text(rel));
      } catch (_) {
        return null;
      }
    },
    find: (predicate, maxDepth, limit) => findFiles(root, predicate, maxDepth, limit),
  };
}

/* ------------------------------------------------------------------ */
/* detectors — each returns { id, label, setup[], build, test } or null */
/* ------------------------------------------------------------------ */

function detectNode(ctx) {
  const pkg = ctx.json("package.json");
  if (!pkg || typeof pkg !== "object") return null;
  const pm = ctx.has("pnpm-lock.yaml") ? "pnpm"
    : ctx.has("yarn.lock") ? "yarn"
    : (ctx.has("bun.lockb") || ctx.has("bun.lock")) ? "bun"
    : "npm";
  const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
  const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies);
  // `npm init` writes a placeholder test script that always fails; that is not a test.
  const real = (name) => typeof scripts[name] === "string" && scripts[name].trim() !== ""
    && !/no test specified/i.test(scripts[name]);
  const run = (name) => `${pm} run ${name}`;
  const typescript = ctx.has("tsconfig.json");

  let build = "";
  if (real("build")) build = run("build");
  else if (typescript && deps.typescript) build = "npx tsc --noEmit";
  else if (real("typecheck")) build = run("typecheck");

  let test = "";
  if (real("test")) test = pm === "bun" ? "bun run test" : `${pm} test`;
  else if (real("test:unit")) test = run("test:unit");

  return {
    id: "node",
    label: `${typescript ? "TypeScript" : "JavaScript"} (${pm})`,
    setup: [`${pm} install`],
    build,
    test,
  };
}

function detectDeno(ctx) {
  const file = ctx.has("deno.json") ? "deno.json" : ctx.has("deno.jsonc") ? "deno.jsonc" : "";
  if (!file) return null;
  const config = ctx.json(file) || {};
  const tasks = config.tasks && typeof config.tasks === "object" ? config.tasks : {};
  return {
    id: "deno",
    label: "Deno",
    setup: [],
    build: tasks.build ? "deno task build" : "",
    test: tasks.test ? "deno task test" : "deno test",
  };
}

function detectPython(ctx) {
  // A project-local virtual environment wins: Debian refuses system-wide pip installs.
  const hasVenv = ctx.has(ctx.win ? ".venv/Scripts/python.exe" : ".venv/bin/python");
  const py = hasVenv
    ? (ctx.win ? ".venv\\Scripts\\python.exe" : ".venv/bin/python")
    : (ctx.win ? "python" : "python3");
  const hasReq = ctx.has("requirements.txt");
  const hasPyproject = ctx.has("pyproject.toml");
  const hasSetup = ctx.has("setup.py");
  const hasPipfile = ctx.has("Pipfile");
  const rootPy = ctx.rootFiles.filter((name) => /\.py$/i.test(name));
  if (!hasReq && !hasPyproject && !hasSetup && !hasPipfile && !rootPy.length) return null;

  const pyproject = ctx.text("pyproject.toml");
  let setup = [];
  let prefix = "";
  let manager = "pip";
  if (ctx.has("uv.lock")) {
    setup = ["uv sync"];
    prefix = "uv run ";
    manager = "uv";
  } else if (ctx.has("poetry.lock") || /\[tool\.poetry\]/.test(pyproject)) {
    setup = ["poetry install"];
    prefix = "poetry run ";
    manager = "poetry";
  } else if (hasPipfile) {
    setup = ["pipenv install --dev"];
    prefix = "pipenv run ";
    manager = "pipenv";
  } else if (hasReq) {
    setup = [`${py} -m pip install -r requirements.txt`];
  } else if (hasPyproject || hasSetup) {
    setup = [`${py} -m pip install -e .`];
  }

  const hasTests = ctx.has("tests") || ctx.has("test") || ctx.has("pytest.ini") || ctx.has("conftest.py")
    || /\[tool\.pytest/.test(pyproject)
    || rootPy.some((name) => /^test_.*\.py$|_test\.py$/i.test(name));

  return {
    id: "python",
    label: `Python (${manager})`,
    setup,
    build: "",
    test: hasTests ? (prefix ? `${prefix}pytest -q` : `${py} -m pytest -q`) : "",
  };
}

function detectMaven(ctx) {
  if (!ctx.has("pom.xml")) return null;
  const mvn = ctx.has("mvnw") ? (ctx.win ? "mvnw.cmd" : "sh ./mvnw") : "mvn";
  const kotlin = /kotlin/i.test(ctx.text("pom.xml"));
  return {
    id: "maven",
    label: `${kotlin ? "Kotlin" : "Java"} (Maven)`,
    setup: [],
    build: `${mvn} -q -B -DskipTests compile`,
    test: `${mvn} -q -B test`,
  };
}

function detectGradle(ctx) {
  const files = ["build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle"];
  const present = files.filter((name) => ctx.has(name));
  if (!present.length) return null;
  const gradle = ctx.has("gradlew") ? (ctx.win ? "gradlew.bat" : "sh ./gradlew") : "gradle";
  const body = present.map((name) => ctx.text(name)).join("\n");
  const kotlin = /kotlin/i.test(body) || ctx.find((name) => /\.kt$/i.test(name), 6, 1).length > 0;
  return {
    id: "gradle",
    label: `${kotlin ? "Kotlin" : "Java"} (Gradle)`,
    setup: [],
    build: `${gradle} build -x test --console=plain`,
    test: `${gradle} test --console=plain`,
  };
}

function detectSbt(ctx) {
  if (!ctx.has("build.sbt")) return null;
  return { id: "sbt", label: "Scala (sbt)", setup: [], build: "sbt -batch compile", test: "sbt -batch test" };
}

function detectDotnet(ctx) {
  const isSolution = (name) => /\.(sln|slnx)$/i.test(name);
  const isProject = (name) => /\.(csproj|fsproj|vbproj)$/i.test(name);
  const projects = ctx.find((name) => isProject(name), 4);
  const rootSolutions = ctx.rootFiles.filter(isSolution).sort();
  const rootProjects = ctx.rootFiles.filter(isProject).sort();
  if (!projects.length && !rootSolutions.length) return null;

  const isTestProject = (rel) => /Microsoft\.NET\.Test\.Sdk|xunit|nunit|MSTest/i.test(ctx.text(rel));
  const testProjects = projects.filter(isTestProject);
  const language = projects.some((p) => /\.fsproj$/i.test(p)) ? "F#"
    : projects.some((p) => /\.vbproj$/i.test(p)) ? "VB" : "C#";
  const quote = (rel) => `"${rel}"`;

  // A solution or project in the root: `dotnet` finds it. More than one needs naming.
  const rootCount = rootSolutions.length + rootProjects.length;
  if (rootCount >= 1) {
    const target = rootSolutions.length === 1 && rootCount === 1 ? ""
      : rootSolutions.length ? ` ${quote(rootSolutions[0])}`
      : rootProjects.length === 1 ? "" : ` ${quote(rootProjects[0])}`;
    return {
      id: "dotnet",
      label: `${language} (.NET)`,
      setup: [`dotnet restore${target}`],
      build: `dotnet build${target} --nologo`,
      test: testProjects.length ? `dotnet test${target} --nologo` : "",
    };
  }

  // Projects only in subfolders: name them explicitly (dotnet test also builds).
  const appProjects = projects.filter((p) => !testProjects.includes(p)).slice(0, 4);
  return {
    id: "dotnet",
    label: `${language} (.NET)`,
    setup: [],
    build: testProjects.length ? "" : appProjects.map((p) => `dotnet build ${quote(p)} --nologo`).join(" && "),
    test: testProjects.slice(0, 4).map((p) => `dotnet test ${quote(p)} --nologo`).join(" && "),
  };
}

function detectGo(ctx) {
  if (!ctx.has("go.mod")) return null;
  return { id: "go", label: "Go", setup: ["go mod download"], build: "go build ./...", test: "go test ./..." };
}

function detectRust(ctx) {
  if (!ctx.has("Cargo.toml")) return null;
  return { id: "rust", label: "Rust (Cargo)", setup: ["cargo fetch"], build: "cargo build", test: "cargo test" };
}

function detectCMake(ctx) {
  if (!ctx.has("CMakeLists.txt")) return null;
  const body = ["CMakeLists.txt", "tests/CMakeLists.txt", "test/CMakeLists.txt"]
    .map((name) => ctx.text(name)).join("\n");
  const hasTests = /enable_testing|add_test\s*\(|include\s*\(\s*CTest\s*\)|gtest_discover_tests|catch_discover_tests/i.test(body);
  return {
    id: "cmake",
    label: "C/C++ (CMake)",
    setup: [],
    build: "cmake -S . -B build && cmake --build build",
    test: hasTests ? "ctest --test-dir build --output-on-failure" : "",
  };
}

function detectMeson(ctx) {
  if (!ctx.has("meson.build")) return null;
  return {
    id: "meson",
    label: "C/C++ (Meson)",
    setup: [],
    build: "meson setup build && meson compile -C build",
    test: "meson test -C build --print-errorlogs",
  };
}

function detectMake(ctx) {
  const file = ["Makefile", "makefile", "GNUmakefile"].find((name) => ctx.rootFiles.includes(name));
  if (!file) return null;
  const body = ctx.text(file);
  const target = /^test\s*:/m.test(body) ? "test" : /^check\s*:/m.test(body) ? "check" : "";
  return { id: "make", label: "Make", setup: [], build: "make", test: target ? `make ${target}` : "" };
}

function detectSwift(ctx) {
  if (!ctx.has("Package.swift")) return null;
  return {
    id: "swift",
    label: "Swift (SwiftPM)",
    setup: ["swift package resolve"],
    build: "swift build",
    test: ctx.has("Tests") ? "swift test" : "",
  };
}

function detectDart(ctx) {
  if (!ctx.has("pubspec.yaml")) return null;
  const flutter = /sdk:\s*flutter/i.test(ctx.text("pubspec.yaml"));
  const tool = flutter ? "flutter" : "dart";
  return {
    id: tool,
    label: flutter ? "Dart (Flutter)" : "Dart",
    setup: [`${tool} pub get`],
    build: `${tool} analyze`,
    test: ctx.has("test") ? `${tool} test` : "",
  };
}

function detectPhp(ctx) {
  const composer = ctx.json("composer.json");
  if (!composer || typeof composer !== "object") return null;
  const scripts = composer.scripts && typeof composer.scripts === "object" ? composer.scripts : {};
  const hasPhpunit = ctx.has("phpunit.xml") || ctx.has("phpunit.xml.dist");
  const phpunit = ctx.win ? "vendor\\bin\\phpunit" : "vendor/bin/phpunit";
  return {
    id: "php",
    label: "PHP (Composer)",
    setup: ["composer install"],
    build: "",
    test: scripts.test ? "composer test" : hasPhpunit ? phpunit : "",
  };
}

function detectRuby(ctx) {
  if (!ctx.has("Gemfile")) return null;
  const test = ctx.has("spec") ? "bundle exec rspec"
    : (ctx.has("Rakefile") && ctx.has("test")) ? "bundle exec rake test" : "";
  return { id: "ruby", label: "Ruby (Bundler)", setup: ["bundle install"], build: "", test };
}

function detectElixir(ctx) {
  if (!ctx.has("mix.exs")) return null;
  return { id: "elixir", label: "Elixir (Mix)", setup: ["mix deps.get"], build: "mix compile", test: "mix test" };
}

function detectHaskell(ctx) {
  if (ctx.has("stack.yaml")) {
    return { id: "haskell", label: "Haskell (Stack)", setup: [], build: "stack build", test: "stack test" };
  }
  if (ctx.rootFiles.some((name) => /\.cabal$/i.test(name)) || ctx.has("cabal.project")) {
    return { id: "haskell", label: "Haskell (Cabal)", setup: [], build: "cabal build", test: "cabal test" };
  }
  return null;
}

function detectZig(ctx) {
  if (!ctx.has("build.zig")) return null;
  return { id: "zig", label: "Zig", setup: [], build: "zig build", test: "zig build test" };
}

function detectClojure(ctx) {
  if (ctx.has("deps.edn")) {
    return {
      id: "clojure",
      label: "Clojure (tools.deps)",
      setup: ["clojure -P"],
      build: "",
      // Common test aliases; the project decides which exists.
      test: "clojure -M:test",
    };
  }
  if (ctx.has("project.clj")) {
    return { id: "clojure", label: "Clojure (Leiningen)", setup: ["lein deps"], build: "lein compile", test: "lein test" };
  }
  return null;
}

function detectErlang(ctx) {
  if (!ctx.has("rebar.config")) return null;
  return { id: "erlang", label: "Erlang (rebar3)", setup: ["rebar3 get-deps"], build: "rebar3 compile", test: "rebar3 eunit" };
}

function detectOCaml(ctx) {
  if (!ctx.has("dune-project")) return null;
  return { id: "ocaml", label: "OCaml (Dune)", setup: [], build: "dune build", test: "dune test" };
}

function detectCrystal(ctx) {
  if (!ctx.has("shard.yml")) return null;
  return {
    id: "crystal",
    label: "Crystal (Shards)",
    setup: ["shards install"],
    build: "shards build",
    test: ctx.has("spec") ? "crystal spec" : "",
  };
}

function detectNim(ctx) {
  const nimble = ctx.rootFiles.find((name) => /\.nimble$/i.test(name));
  if (!nimble) return null;
  const hasTests = ctx.has("tests") || /task\s+test\b/.test(ctx.text(nimble));
  return { id: "nim", label: "Nim (Nimble)", setup: ["nimble install -d -y"], build: "nimble build -y", test: hasTests ? "nimble test -y" : "" };
}

function detectJulia(ctx) {
  // Julia uses Project.toml; distinguish from other TOML manifests by its typical keys.
  if (!ctx.has("Project.toml")) return null;
  const body = ctx.text("Project.toml");
  if (!/\[deps\]|\[compat\]|^uuid\s*=|^name\s*=/m.test(body)) return null;
  const run = (expr) => `julia --project=. -e "${expr}"`;
  return {
    id: "julia",
    label: "Julia (Pkg)",
    setup: [run("using Pkg; Pkg.instantiate()")],
    build: "",
    test: ctx.has("test") ? run("using Pkg; Pkg.test()") : "",
  };
}

function detectDlang(ctx) {
  if (!ctx.has("dub.json") && !ctx.has("dub.sdl")) return null;
  return { id: "dlang", label: "D (dub)", setup: ["dub fetch --cache=local"], build: "dub build", test: "dub test" };
}

function detectPerl(ctx) {
  const hasCpanfile = ctx.has("cpanfile");
  const hasMakefilePL = ctx.has("Makefile.PL");
  const hasBuildPL = ctx.has("Build.PL");
  if (!hasCpanfile && !hasMakefilePL && !hasBuildPL) return null;
  const setup = [];
  if (hasCpanfile) setup.push("cpanm --installdeps .");
  return {
    id: "perl",
    label: "Perl",
    setup,
    build: "",
    test: ctx.has("t") ? "prove -l t" : "",
  };
}

function detectR(ctx) {
  // An R package is a DESCRIPTION file naming a Package.
  if (!ctx.has("DESCRIPTION") || !/^Package\s*:/m.test(ctx.text("DESCRIPTION"))) return null;
  return {
    id: "r",
    label: "R (package)",
    setup: ['Rscript -e "if(!requireNamespace(\'remotes\'))install.packages(\'remotes\');remotes::install_deps(dependencies=TRUE)"'],
    build: "R CMD build .",
    test: 'Rscript -e "if(requireNamespace(\'testthat\',quietly=TRUE))testthat::test_local() else devtools::test()"',
  };
}

// Order matters: the first toolchain with a build or test command drives
// verification. Specific manifests come before generic wrappers like Make.
const DETECTORS = [
  detectNode, detectDeno, detectPython, detectMaven, detectGradle, detectSbt,
  detectDotnet, detectGo, detectRust, detectCMake, detectMeson, detectSwift,
  detectDart, detectPhp, detectRuby, detectElixir, detectHaskell, detectZig,
  detectClojure, detectErlang, detectOCaml, detectCrystal, detectNim, detectJulia,
  detectDlang, detectPerl, detectR,
  detectMake,
];

/** Every toolchain found in `root`, in priority order. */
function detectToolchains(root, options = {}) {
  const ctx = makeContext(root, options.platform || process.platform);
  const found = [];
  for (const detect of DETECTORS) {
    let result = null;
    try {
      result = detect(ctx);
    } catch (_) { /* a broken manifest must not stop detection of the others */ }
    if (result) found.push(result);
  }
  return found;
}

/** Install commands for every toolchain present, without duplicates. */
function detectSetupCommands(root, options) {
  const seen = new Set();
  const out = [];
  for (const toolchain of detectToolchains(root, options)) {
    for (const command of toolchain.setup) {
      if (seen.has(command)) continue;
      seen.add(command);
      out.push(command);
    }
  }
  return out;
}

/** Build/test commands from the first toolchain that can verify anything. */
function detectVerifyCommands(root, options) {
  const primary = detectToolchains(root, options).find((t) => t.build || t.test);
  if (!primary) return { build: "", test: "", toolchain: "", label: "" };
  return { build: primary.build, test: primary.test, toolchain: primary.id, label: primary.label };
}

/* ------------------------------------------------------------------ */
/* missing build tools: read the failure, work out what to install     */
/* ------------------------------------------------------------------ */

// "sh: 1: mvn: not found", "bash: line 1: gradle: command not found", zsh, cmd.exe, env, Go, Java.
const NOT_FOUND_PATTERNS = [
  /(?:^|\n)\s*(?:\/bin\/)?(?:ba|z|da)?sh: (?:line )?(?:\d+: )?([\w.+-]+): (?:command )?not found/g,
  /(?:^|\n)\s*([\w.+-]+): command not found/g,
  /command not found: ([\w.+-]+)/g,
  /'([\w.+-]+)' is not recognized as an internal or external command/g,
  /env: ['‘]?([\w.+-]+)['’]?: No such file or directory/g,
  /exec: "([\w.+-]+)": executable file not found/g,
  /Cannot run program "([\w.+-]+)"/g,
];

// Failures that name no command but still mean a tool is missing.
const SIGNATURES = [
  [/No CMAKE_(?:C|CXX)_COMPILER could be found|CMAKE_(?:C|CXX)_COMPILER not set|is not able to compile a simple test program/i, "g++"],
  [/linker `cc` not found|C compiler "gcc" not found|C compiler cannot create executables/i, "gcc"],
  [/CMake was unable to find a build program|CMAKE_MAKE_PROGRAM is not set/i, "make"],
  [/JAVA_HOME is not set|JAVA_HOME environment variable is not defined|No compiler is provided in this environment|Unable to locate a Java Runtime/i, "javac"],
  [/No module named pytest/i, "pytest"],
  [/No module named pip\b/i, "pip"],
  [/externally-managed-environment/i, "python-venv"],
  [/ensurepip is not available|No module named venv\b/i, "python3-venv"],
  [/You must install or update \.NET|No \.NET SDKs were found/i, "dotnet"],
  [/unable to find ninja|ninja: (?:command )?not found/i, "ninja"],
];

/**
 * Read failed command results and name the build tools that are missing.
 * `results` is a list of { exitCode, output } (successful ones are ignored).
 */
function diagnoseMissingTools(results) {
  const found = [];
  const add = (name) => {
    const tool = String(name).replace(/\.(exe|cmd|bat)$/i, "");
    if (!/^[A-Za-z][\w.+-]{0,30}$/.test(tool)) return;
    // "zsh: command not found: cargo" — the shell reporting the error is not the missing tool.
    if (/^(sh|bash|zsh|dash|ksh|fish|env|sudo|cmd|powershell)$/i.test(tool)) return;
    if (!found.includes(tool)) found.push(tool);
  };
  for (const result of results || []) {
    if (!result || result.exitCode === 0) continue;
    const text = String(result.output || "");
    for (const pattern of NOT_FOUND_PATTERNS) {
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(text)) !== null) add(match[1]);
    }
    for (const [pattern, tool] of SIGNATURES) {
      if (pattern.test(text)) add(tool);
    }
  }
  return found;
}

// Debian / Ubuntu package(s) that provide each tool.
const DEBIAN_PACKAGES = {
  node: ["nodejs", "npm"], nodejs: ["nodejs", "npm"], npm: ["npm"], npx: ["npm"],
  python3: ["python3"], python: ["python-is-python3"], pip: ["python3-pip"], pip3: ["python3-pip"],
  pytest: ["python3-pytest"], "python3-venv": ["python3-venv"], poetry: ["python3-poetry"], pipenv: ["pipenv"],
  java: ["default-jdk"], javac: ["default-jdk"], mvn: ["maven"], gradle: ["gradle"], kotlinc: ["kotlin"],
  gcc: ["build-essential"], "g++": ["build-essential"], cc: ["build-essential"], "c++": ["build-essential"],
  make: ["build-essential"], cmake: ["cmake"], ctest: ["cmake"], meson: ["meson", "ninja-build"],
  ninja: ["ninja-build"], "pkg-config": ["pkg-config"],
  go: ["golang-go"], cargo: ["cargo"], rustc: ["rustc"],
  php: ["php-cli"], composer: ["composer"], phpunit: ["phpunit"],
  ruby: ["ruby-full"], gem: ["ruby-full"], bundle: ["ruby-bundler"], bundler: ["ruby-bundler"],
  rspec: ["ruby-rspec"], rake: ["rake"],
  mix: ["elixir"], elixir: ["elixir"], erl: ["erlang"], rebar3: ["rebar3"],
  ghc: ["ghc"], cabal: ["cabal-install"], stack: ["haskell-stack"],
  clojure: ["clojure"], lein: ["leiningen"], ocaml: ["ocaml"], dune: ["ocaml-dune"],
  nim: ["nim"], nimble: ["nim"], dub: ["dub"], prove: ["perl"], cpanm: ["cpanminus"],
  Rscript: ["r-base"], R: ["r-base"], git: ["git"], curl: ["curl"], unzip: ["unzip"],
};

// Installed through npm once npm itself exists.
const NPM_GLOBALS = { pnpm: "pnpm", yarn: "yarn" };

// Not in Debian's own archive: a person has to choose the source.
const MANUAL_HINTS = {
  dotnet: "Install the .NET SDK from Microsoft's Debian package feed (packages.microsoft.com), e.g. the dotnet-sdk-8.0 package.",
  swift: "Install Swift from swift.org (not packaged by Debian).",
  dart: "Install the Dart SDK from dart.dev.",
  flutter: "Install Flutter from flutter.dev.",
  zig: "Install Zig from ziglang.org.",
  crystal: "Install Crystal from crystal-lang.org.",
  julia: "Install Julia from julialang.org.",
  deno: "Install Deno from deno.com.",
  bun: "Install Bun from bun.sh.",
  sbt: "Install sbt from scala-sbt.org.",
  uv: "Install uv from docs.astral.sh/uv.",
};

/**
 * Turn a list of missing tools into install commands.
 * Returns { commands, packages, manual: [{ tool, hint }] }.
 *
 * System packages use `sudo -n` (never prompts): if sudo needs a password the
 * command fails cleanly and the caller reports it instead of hanging.
 */
function planToolInstall(tools, options = {}) {
  const platform = options.platform || process.platform;
  const hasApt = options.hasApt !== false && platform === "linux";
  const root = options.root || "";
  const venvPython = root && fs.existsSync(path.join(root, ".venv", "bin", "python")) ? ".venv/bin/python" : "";

  const packages = [];
  const npmGlobals = [];
  const tail = []; // commands that need no root and run after the system packages
  const manual = [];
  let makeVenv = false;

  for (const tool of tools || []) {
    if (tool === "python-venv") {
      makeVenv = true;
      continue;
    }
    if (tool === "python3-venv") makeVenv = true; // create the venv once the package is there
    if ((tool === "pytest" || tool === "pip") && venvPython) {
      // Inside a project venv, Python packages are installed with its own pip.
      if (tool === "pytest") tail.push(`${venvPython} -m pip install pytest`);
      continue;
    }
    if (NPM_GLOBALS[tool]) {
      npmGlobals.push(NPM_GLOBALS[tool]);
      continue;
    }
    if (MANUAL_HINTS[tool]) {
      manual.push({ tool, hint: MANUAL_HINTS[tool] });
      continue;
    }
    const wanted = DEBIAN_PACKAGES[tool];
    if (wanted && hasApt) {
      for (const name of wanted) if (!packages.includes(name)) packages.push(name);
    } else if (wanted) {
      manual.push({ tool, hint: `Install ${tool} with this system's package manager (Debian package: ${wanted.join(", ")}).` });
    } else {
      manual.push({ tool, hint: `No known package for "${tool}"; install it by hand or put an explicit setup command in the job.` });
    }
  }

  const commands = [];
  if (packages.length) {
    commands.push("sudo -n apt-get update -qq");
    commands.push(`sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y ${packages.join(" ")}`);
  }
  if (npmGlobals.length) {
    if (hasApt) commands.push(`sudo -n npm install -g ${npmGlobals.join(" ")}`);
    else for (const name of npmGlobals) manual.push({ tool: name, hint: `Run: npm install -g ${name}` });
  }
  if (makeVenv && platform !== "win32" && !venvPython) commands.push("python3 -m venv .venv");
  commands.push(...tail);
  return { commands, packages, manual };
}

module.exports = {
  IGNORE_DIRS,
  isSourceFile,
  findFiles,
  detectToolchains,
  detectSetupCommands,
  detectVerifyCommands,
  diagnoseMissingTools,
  planToolInstall,
};
