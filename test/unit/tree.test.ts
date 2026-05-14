import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildTree } from "../../src/workspace/tree.js";

describe("buildTree", () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "tree-test-"));
    await mkdir(path.join(root, "src", "deep", "deeper"), { recursive: true });
    await mkdir(path.join(root, "node_modules", "junk"), { recursive: true });
    await writeFile(path.join(root, "README.md"), "hi");
    await writeFile(path.join(root, "src", "index.ts"), "export {}");
    await writeFile(path.join(root, "src", "deep", "deeper", "leaf.txt"), "x");
    await symlink("/etc", path.join(root, "link-to-etc"));
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("annotates files with size and directories with children", async () => {
    const tree = await buildTree(root, root);
    expect(tree.type).toBe("dir");
    expect(tree.path).toBe("");

    const names = tree.children?.map((c) => c.name) ?? [];
    expect(names).toContain("src");
    expect(names).toContain("README.md");

    const readme = tree.children?.find((c) => c.name === "README.md");
    expect(readme?.type).toBe("file");
    expect(readme?.size).toBe(2);
  });

  it("ignores node_modules / .git by default", async () => {
    const tree = await buildTree(root, root);
    expect(tree.children?.map((c) => c.name)).not.toContain("node_modules");
  });

  it("lists symlinks without following them", async () => {
    const tree = await buildTree(root, root);
    const link = tree.children?.find((c) => c.name === "link-to-etc");
    expect(link?.type).toBe("file");
    expect(link?.children).toBeUndefined();
  });

  it("respects maxDepth and marks truncated directories", async () => {
    const tree = await buildTree(root, root, { maxDepth: 1 });
    const src = tree.children?.find((c) => c.name === "src");
    expect(src?.type).toBe("dir");
    expect(src?.truncated).toBe(true);
    expect(src?.children).toEqual([]);
  });

  it("sorts directories before files", async () => {
    const tree = await buildTree(root, root);
    const types = (tree.children ?? []).map((c) => c.type);
    const firstFile = types.indexOf("file");
    const lastDir = types.lastIndexOf("dir");
    expect(lastDir).toBeLessThan(firstFile);
  });
});
