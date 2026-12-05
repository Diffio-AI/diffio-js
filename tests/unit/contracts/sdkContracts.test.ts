import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import * as sdk from "../../../src";
import { DiffioApiError, DiffioClient, DiffioError, DiffioUploadError } from "../../../src";

const ROOT = join(__dirname, "..", "..", "..");
const SRC_DIR = join(ROOT, "src");

const PASCAL_CASE = /^[A-Z][A-Za-z0-9]*$/;
const CAMEL_CASE = /^[a-z][A-Za-z0-9]*$/;
const SNAKE_CASE = /^[a-z][a-z0-9_]*$/;

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      files.push(full);
    }
  }
  return files.sort();
}

function parseSourceFile(filePath: string): ts.SourceFile {
  const text = readFileSync(filePath, "utf8");
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
}

function isPrivateOrProtected(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return Boolean(
    ts.getModifiers(node)?.some(
      (m) => m.kind === ts.SyntaxKind.PrivateKeyword || m.kind === ts.SyntaxKind.ProtectedKeyword
    )
  );
}

function propertyNameText(name: ts.PropertyName): string | null {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function collectTypeMembers(
  node: ts.InterfaceDeclaration | ts.TypeLiteralNode,
  prefix: string,
  out: Array<{ path: string; name: string }>
): void {
  for (const member of node.members) {
    if (!ts.isPropertySignature(member)) continue;
    const propName = propertyNameText(member.name);
    if (!propName) continue;
    const fullPath = `${prefix}.${propName}`;
    out.push({ path: fullPath, name: propName });
    if (member.type) {
      walkTypeLiterals(member.type, fullPath, out);
    }
  }
}

function walkTypeLiterals(
  typeNode: ts.TypeNode,
  prefix: string,
  out: Array<{ path: string; name: string }>
): void {
  if (ts.isTypeLiteralNode(typeNode)) {
    collectTypeMembers(typeNode, prefix, out);
  } else if (ts.isArrayTypeNode(typeNode)) {
    walkTypeLiterals(typeNode.elementType, `${prefix}[]`, out);
  } else if (ts.isUnionTypeNode(typeNode) || ts.isIntersectionTypeNode(typeNode)) {
    for (const part of typeNode.types) {
      walkTypeLiterals(part, prefix, out);
    }
  } else if (ts.isParenthesizedTypeNode(typeNode)) {
    walkTypeLiterals(typeNode.type, prefix, out);
  } else if (ts.isTypeReferenceNode(typeNode) && typeNode.typeArguments) {
    for (const arg of typeNode.typeArguments) {
      walkTypeLiterals(arg, prefix, out);
    }
  }
}

function extractReadmeMethodReferenceMethods(readme: string): string[] {
  const sectionMatch = readme.match(/## Method reference\s*\n([\s\S]*?)(?=\n## |\s*$)/);
  if (!sectionMatch) return [];
  const methods: string[] = [];
  for (const line of sectionMatch[1].split("\n")) {
    if (!line.startsWith("|")) continue;
    const cells = line.split("|").map((c) => c.trim());
    const methodCell = cells[1] ?? "";
    if (!methodCell || methodCell === "Method" || /^-+$/.test(methodCell)) continue;
    for (const backtickMatch of methodCell.matchAll(/`([^`]+)`/g)) {
      const expr = backtickMatch[1].replace(/\(.*$/, "").trim();
      if (!expr) continue;
      if (expr.includes("/")) {
        const dotIdx = expr.indexOf(".");
        if (dotIdx !== -1) {
          const prefix = expr.slice(0, dotIdx);
          const names = expr.slice(dotIdx + 1).split("/");
          for (const name of names) {
            methods.push(`${prefix}.${name.trim()}`);
          }
        }
      } else {
        methods.push(expr);
      }
    }
  }
  return methods;
}

describe("SDK contracts", () => {
  const srcFiles = collectTsFiles(SRC_DIR);

  test("tsconfig enforces strict mode and declarations", () => {
    const tsconfig = JSON.parse(readFileSync(join(ROOT, "tsconfig.json"), "utf8")) as {
      compilerOptions: Record<string, unknown>;
    };
    expect(tsconfig.compilerOptions.strict).toBe(true);
    expect(tsconfig.compilerOptions.declaration).toBe(true);
  });

  test("src/ contains no explicit any types and no tab indentation", () => {
    const anyViolations: string[] = [];
    const tabViolations: string[] = [];

    for (const file of srcFiles) {
      const text = readFileSync(file, "utf8");
      const rel = relative(ROOT, file);
      text.split("\n").forEach((line, idx) => {
        if (/^\t/.test(line)) {
          tabViolations.push(`${rel}:${idx + 1}`);
        }
      });

      const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (node.kind === ts.SyntaxKind.AnyKeyword) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          anyViolations.push(`${rel}:${line + 1}`);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }

    expect(anyViolations).toEqual([]);
    expect(tabViolations).toEqual([]);
  });

  test("exported types/classes are PascalCase, exported functions and public methods are camelCase", () => {
    const violations: string[] = [];

    for (const file of srcFiles) {
      const rel = relative(ROOT, file);
      const sf = parseSourceFile(file);

      const checkNode = (node: ts.Node) => {
        if (
          (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) &&
          hasExportModifier(node) &&
          node.name
        ) {
          if (!PASCAL_CASE.test(node.name.text)) {
            violations.push(`${rel}: exported type/class "${node.name.text}" must be PascalCase`);
          }
        }
        if (ts.isFunctionDeclaration(node) && hasExportModifier(node) && node.name) {
          if (!CAMEL_CASE.test(node.name.text)) {
            violations.push(`${rel}: exported function "${node.name.text}" must be camelCase`);
          }
        }
        if (ts.isClassDeclaration(node) && hasExportModifier(node)) {
          for (const member of node.members) {
            if (ts.isMethodDeclaration(member) && !isPrivateOrProtected(member)) {
              const name = propertyNameText(member.name);
              if (name && !CAMEL_CASE.test(name)) {
                violations.push(`${rel}: public method "${node.name?.text ?? "<anon>"}.${name}" must be camelCase`);
              }
            }
          }
        }
        if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
          for (const stmt of node.body.statements) {
            checkNode(stmt);
          }
        }
      };

      for (const stmt of sf.statements) {
        checkNode(stmt);
      }
    }

    expect(violations).toEqual([]);
  });

  test("all v2 API request and response fields in src/api/types.ts are snake_case", () => {
    const sf = parseSourceFile(join(SRC_DIR, "api", "types.ts"));
    const props: Array<{ path: string; name: string }> = [];

    for (const stmt of sf.statements) {
      if (ts.isInterfaceDeclaration(stmt) && hasExportModifier(stmt)) {
        collectTypeMembers(stmt, stmt.name.text, props);
      }
    }

    expect(props.length).toBeGreaterThan(0);
    const nonSnake = props.filter((p) => !SNAKE_CASE.test(p.name)).map((p) => p.path);
    expect(nonSnake).toEqual([]);
  });

  test("SDK-only option interfaces use camelCase properties", () => {
    const optionFiles: Array<{ file: string; interfaces: string[] }> = [
      { file: join(SRC_DIR, "Client.ts"), interfaces: ["Options"] },
      { file: join(SRC_DIR, "core", "transport.ts"), interfaces: ["RequestOptions"] },
      { file: join(SRC_DIR, "core", "poll.ts"), interfaces: ["WaitOptions"] },
      { file: join(SRC_DIR, "core", "webhookSignature.ts"), interfaces: ["VerifySignatureOptions"] },
      { file: join(SRC_DIR, "api", "resources", "projects.ts"), interfaces: ["ProjectUploadOptions"] },
      { file: join(SRC_DIR, "api", "resources", "generations.ts"), interfaces: ["GenerationDownloadOptions"] }
    ];

    const violations: string[] = [];
    for (const target of optionFiles) {
      const sf = parseSourceFile(target.file);
      const found = new Set<string>();
      const visit = (node: ts.Node) => {
        if (ts.isInterfaceDeclaration(node) && target.interfaces.includes(node.name.text)) {
          found.add(node.name.text);
          for (const member of node.members) {
            if (!ts.isPropertySignature(member)) continue;
            const prop = propertyNameText(member.name);
            if (prop && !CAMEL_CASE.test(prop)) {
              violations.push(`${node.name.text}.${prop} must be camelCase`);
            }
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      for (const expected of target.interfaces) {
        expect(found.has(expected)).toBe(true);
      }
    }

    expect(violations).toEqual([]);
  });

  test("resources target API v2 only (no /v1 routes)", () => {
    const resourceFiles = collectTsFiles(join(SRC_DIR, "api", "resources"));
    const violations: string[] = [];
    for (const file of resourceFiles) {
      const text = readFileSync(file, "utf8");
      if (/["'`]\/v1(?:\/|["'`])/.test(text)) {
        violations.push(relative(ROOT, file));
      }
    }
    expect(violations).toEqual([]);
  });

  test("package.json exports, files, and Node engine contract", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as {
      main: string;
      types: string;
      files: string[];
      engines: { node: string };
    };

    expect(pkg.main).toBe("./dist/index.js");
    expect(pkg.types).toBe("./dist/index.d.ts");
    expect(pkg.files).toEqual(expect.arrayContaining(["dist", "LICENSE", "README.md"]));
    expect(pkg.engines.node).toMatch(/^>=\s*18\./);
  });

  test("all error classes are exported from src/index.ts, inherit DiffioError, and appear in README.md", () => {
    const errorsSf = parseSourceFile(join(SRC_DIR, "errors", "index.ts"));
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const errorNames: string[] = [];

    for (const stmt of errorsSf.statements) {
      if (ts.isClassDeclaration(stmt) && hasExportModifier(stmt) && stmt.name) {
        errorNames.push(stmt.name.text);
      }
    }

    expect(errorNames.length).toBeGreaterThan(0);
    for (const name of errorNames) {
      const exported = (sdk as Record<string, unknown>)[name];
      expect(typeof exported).toBe("function");
      if (name !== "DiffioError") {
        expect(Object.prototype.isPrototypeOf.call(DiffioError.prototype, (exported as { prototype: object }).prototype)).toBe(true);
      }
      expect(readme).toContain(`\`${name}\``);
    }
    expect(Object.prototype.isPrototypeOf.call(DiffioApiError.prototype, DiffioUploadError.prototype)).toBe(true);
  });

  test("README.md Method reference stays in sync with DiffioClient resources and methods", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const documentedList = extractReadmeMethodReferenceMethods(readme);
    const seenDocumented = new Set<string>();
    const duplicatedDocumented: string[] = [];
    for (const entry of documentedList) {
      if (seenDocumented.has(entry)) {
        duplicatedDocumented.push(entry);
      }
      seenDocumented.add(entry);
    }
    expect(duplicatedDocumented).toEqual([]);
    const documented = seenDocumented;
    const client = new DiffioClient({ apiKey: "diffio_test_key" });

    // Every resource method on DiffioClient must be documented in README.md Method reference
    const actualMethods = new Set<string>();
    const clientOwnProps = Object.keys(client) as Array<keyof DiffioClient>;
    for (const key of clientOwnProps) {
      const value = client[key];
      if (!value || typeof value !== "object") continue;
      const proto = Object.getPrototypeOf(value) as Record<string, unknown> | null;
      if (!proto || proto === Object.prototype) continue;
      if (!proto.constructor?.name?.endsWith("Resource")) continue;
      for (const methodName of Object.getOwnPropertyNames(proto)) {
        if (methodName === "constructor") continue;
        if (typeof proto[methodName] === "function" && !methodName.startsWith("_")) {
          // Verify public via AST (skip private methods like GenerationsResource.fetchMedia)
          actualMethods.add(`${String(key)}.${methodName}`);
        }
      }
    }

    // Filter out private methods declared in resource classes using TypeScript AST
    const privateMethods = new Set<string>();
    const resourceFiles = collectTsFiles(join(SRC_DIR, "api", "resources"));
    const classToProp = new Map<string, string>();
    for (const key of clientOwnProps) {
      const value = client[key];
      if (value && typeof value === "object" && value.constructor?.name?.endsWith("Resource")) {
        classToProp.set(value.constructor.name, String(key));
      }
    }
    for (const file of resourceFiles) {
      const sf = parseSourceFile(file);
      for (const stmt of sf.statements) {
        if (!ts.isClassDeclaration(stmt) || !stmt.name) continue;
        const prop = classToProp.get(stmt.name.text);
        if (!prop) continue;
        for (const member of stmt.members) {
          if (ts.isMethodDeclaration(member) && isPrivateOrProtected(member)) {
            const name = propertyNameText(member.name);
            if (name) privateMethods.add(`${prop}.${name}`);
          }
        }
      }
    }

    for (const priv of privateMethods) {
      actualMethods.delete(priv);
    }

    // Top-level helper method
    actualMethods.add("restoreAudio");

    const undocumented = [...actualMethods].filter((m) => !documented.has(m)).sort();
    expect(undocumented).toEqual([]);

    // Every documented method must actually exist on DiffioClient
    const nonexistent: string[] = [];
    for (const entry of documented) {
      if (entry.includes(".")) {
        const [resource, method] = entry.split(".");
        const target = (client as unknown as Record<string, Record<string, unknown>>)[resource];
        if (!target || typeof target[method] !== "function") {
          nonexistent.push(entry);
        }
      } else {
        if (typeof (client as unknown as Record<string, unknown>)[entry] !== "function") {
          nonexistent.push(entry);
        }
      }
    }
    expect(nonexistent).toEqual([]);
  });

  test("README.md documents every DiffioClient.Options and RequestOptions key", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const collectInterfaceKeys = (filePath: string, interfaceName: string): string[] => {
      const sf = parseSourceFile(filePath);
      const keys: string[] = [];
      const visit = (node: ts.Node) => {
        if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
          for (const member of node.members) {
            if (!ts.isPropertySignature(member)) continue;
            const prop = propertyNameText(member.name);
            if (prop) keys.push(prop);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      return keys;
    };

    const clientOptions = collectInterfaceKeys(join(SRC_DIR, "Client.ts"), "Options");
    const requestOptions = collectInterfaceKeys(join(SRC_DIR, "core", "transport.ts"), "RequestOptions");

    expect(clientOptions.length).toBeGreaterThan(0);
    expect(requestOptions.length).toBeGreaterThan(0);

    for (const opt of [...clientOptions, ...requestOptions]) {
      expect(readme).toContain(`\`${opt}\``);
    }
  });

  test("wait helpers eagerly reject blank IDs with TypeError before polling or hitting fetch", async () => {
    let fetchCalls = 0;
    const client = new DiffioClient({
      apiKey: "diffio_test_key",
      fetch: (async () => {
        fetchCalls += 1;
        throw new Error("fetch should not be called");
      }) as typeof fetch
    });

    const aborted = new AbortController();
    aborted.abort();

    await expect(client.generations.wait("  ", "gen_1", { signal: aborted.signal })).rejects.toThrow(TypeError);
    await expect(client.generations.wait("proj_1", "", { signal: aborted.signal })).rejects.toThrow(TypeError);
    await expect(client.exports.wait("  ", "gen_1", "exp_1", { signal: aborted.signal })).rejects.toThrow(TypeError);
    await expect(client.exports.wait("proj_1", " ", "exp_1", { signal: aborted.signal })).rejects.toThrow(TypeError);
    await expect(client.exports.wait("proj_1", "gen_1", "", { signal: aborted.signal })).rejects.toThrow(TypeError);
    await expect(client.assistant.waitTurn(" ", "gen_1", "turn_1", { signal: aborted.signal })).rejects.toThrow(TypeError);
    await expect(client.assistant.waitTurn("proj_1", "", "turn_1", { signal: aborted.signal })).rejects.toThrow(TypeError);
    await expect(client.assistant.waitTurn("proj_1", "gen_1", "  ", { signal: aborted.signal })).rejects.toThrow(TypeError);

    expect(fetchCalls).toBe(0);
  });

  test("create methods guard against non-object params, blank required strings, and non-string metadata values", async () => {
    let fetchCalls = 0;
    const client = new DiffioClient({
      apiKey: "diffio_test_key",
      fetch: (async () => {
        fetchCalls += 1;
        throw new Error("fetch should not be called");
      }) as typeof fetch
    });

    for (const invalid of [null, undefined, "not-an-object", 42, ["arr"]]) {
      await expect(client.projects.create(invalid as unknown as never)).rejects.toThrow(TypeError);
      await expect(client.generations.create("proj_1", invalid as unknown as never)).rejects.toThrow(TypeError);
    }

    await expect(client.projects.create({ file_name: "   " })).rejects.toThrow(TypeError);
    await expect(
      client.projects.create({ file_name: "clip.mp3", metadata: { ok: "yes", bad: 123 as unknown as string } })
    ).rejects.toThrow(TypeError);
    await expect(
      client.projects.create({ file_name: "clip.mp3", metadata: ["not-a-record"] as unknown as Record<string, string> })
    ).rejects.toThrow(TypeError);
    await expect(client.generations.create(" ", { model: "diffio-flash" })).rejects.toThrow(TypeError);
    await expect(client.generations.create("proj_1", { model: "   " })).rejects.toThrow(TypeError);

    expect(fetchCalls).toBe(0);
  });
});
