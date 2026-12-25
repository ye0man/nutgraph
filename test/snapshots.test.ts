import assert from "node:assert/strict";
import { test } from "node:test";
import { buildChangelog } from "../src/build/changelog.js";
import { reportedMints } from "../src/build/compat.js";
import { decode, encode, slim } from "../src/build/snapshots.js";

const graph = (version: string, range: string) => ({
  schema_version: "1.3.0",
  generated_at: "2026-01-02T03:00:00.000Z",
  nodes: [
    { id: "o/lib", type: "core_lib", name: "lib", status: "active", description: "dropped", metrics: { stars: 9 } },
    { id: "o/app", type: "wallet", name: "app", status: "active", linkage: "dependency" },
    { id: "mint:ab", type: "mint_instance", name: "M", status: "active", software: "Nutshell", software_version: version },
    { id: "mint:old", type: "mint_instance", name: "Old", status: "active" },
  ],
  edges: [
    { from: "o/app", to: "o/lib", type: "depends_on", declared_range: range, latest_at_build: "2.0.0", packages: [{ name: "@o/lib", range }], sources: [{ kind: "manifest" }] },
    { from: "mint:old", to: "o/lib", type: "runs", sources: [{ kind: "mint-probe", ref: "version Nutshell/0.20.0" }] },
    { from: "o/app", to: "NUT-07", type: "implements", sources: [] },
  ],
});

test("a slim snapshot keeps what comparisons read, and nothing else", () => {
  const text = encode(slim(graph("0.22.1", "^1.0.0")));
  // One row per line, so a night's change is a few lines in a diff.
  assert.equal(text.split("\n").filter((l) => l.startsWith("[\"")).length, 4 + 2);
  assert.ok(!text.includes("dropped") && !text.includes("stars") && !text.includes("implements"));

  const back = decode("2026-01-02", JSON.parse(text))!;
  assert.equal(back.schema_version, "1.3.0");
  assert.deepEqual(back.nodes[1], { id: "o/app", type: "wallet", name: "app", status: "active", linkage: "dependency" });
  assert.deepEqual(back.edges[0], {
    from: "o/app", to: "o/lib", type: "depends_on", declared_range: "^1.0.0", latest_at_build: "2.0.0", packages: [{ name: "@o/lib" }],
  });
  // A mint's version survives both ways it has been stored.
  assert.deepEqual(reportedMints(back).map((m) => `${m.software} ${m.version}`), ["Nutshell 0.22.1", "Nutshell 0.20.0"]);
});

test("a full graph and its slim form produce the same changelog", () => {
  const before = graph("0.22.0", "^1.0.0");
  const after = graph("0.22.1", "^2.0.0");
  const full = [decode("2026-01-01", before)!, decode("2026-01-02", after)!];
  const slimmed = [
    decode("2026-01-01", JSON.parse(encode(slim(before))))!,
    decode("2026-01-02", JSON.parse(encode(slim(after))))!,
  ];
  const log = (s: typeof full) => buildChangelog(s, "2026-01-02T00:00:00Z", "1").days;
  assert.deepEqual(log(slimmed), log(full));
  assert.equal(log(slimmed)[0]!.events[0]!.text, "app moved lib from ^1.0.0 to ^2.0.0.");
});

test("something that is not a snapshot is not read as one", () => {
  assert.equal(decode("2026-01-01", { nodes: "x" }), undefined);
  assert.equal(decode("2026-01-01", null), undefined);
});
