import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

// The services Native runs, built by a desktop release from the source package
// it ships (apps/desktop/scripts/build-native-runtime.mjs): Web's production
// files and static host, Node Services bundled with the node_modules it loads
// at runtime. The desktop unpacks them here; with them Native installs no
// packages and runs no development servers. Every target shares the layout.
export const NATIVE_RUNTIME_DIRECTORY = ".simplexai-runtime/offline";
export const NATIVE_RUNTIME_FILES = "files.json";
export const NATIVE_RUNTIME_SCHEMA = 1;
// Records that the runtime matched files.json once, keyed by that file's
// sha256: the desktop writes it after unpacking an archive it verified, and
// checkNativeRuntime after hashing every file. A runtime with a matching
// record is checked by size, with hashes for known release entry points.
// Hashing its ~11k files took Windows
// (with Defender scanning each read) about six minutes on every install.
export const NATIVE_RUNTIME_VERIFIED = "verified.json";
// Files hashed or checked at once.
const CONCURRENCY = 16;

export interface NativeRuntimeFile {
  bytes: number;
  sha256: string;
}
export interface NativeRuntime {
  schema: number;
  target: string;
  sourceCommit: string;
  sourceArchiveSha256: string;
  files: Record<string, NativeRuntimeFile>;
}

// Entries the services start from; a runtime without them is not one.
const ENTRIES = [
  "web/static-host.mjs",
  "web/dist/index.html",
  "node-services/dist/main.js",
  "node-services/dist/supervisor.js",
];

const safePath = (file: string) =>
  file.length > 0 &&
  !file.includes("\\") &&
  !file.includes("\0") &&
  !path.posix.isAbsolute(file) &&
  !/^[A-Za-z]:/.test(file) &&
  file.split("/").every((part) => part !== "" && part !== "." && part !== "..");

export function parseNativeRuntime(value: unknown): NativeRuntime {
  const manifest = value as NativeRuntime;
  const valid =
    !!manifest &&
    typeof manifest === "object" &&
    manifest.schema === NATIVE_RUNTIME_SCHEMA &&
    typeof manifest.target === "string" &&
    /^[0-9a-f]{40}$/.test(manifest.sourceCommit ?? "") &&
    /^[0-9a-f]{64}$/.test(manifest.sourceArchiveSha256 ?? "") &&
    !!manifest.files &&
    typeof manifest.files === "object" &&
    Object.entries(manifest.files).every(
      ([file, item]) =>
        safePath(file) &&
        file !== NATIVE_RUNTIME_FILES &&
        file !== NATIVE_RUNTIME_VERIFIED &&
        !!item &&
        /^[0-9a-f]{64}$/.test(item.sha256 ?? "") &&
        Number.isSafeInteger(item.bytes) &&
        item.bytes >= 0,
    ) &&
    ENTRIES.every((entry) => entry in manifest.files);
  if (!valid) throw new Error("Invalid Native runtime manifest.");
  return {
    schema: manifest.schema,
    target: manifest.target,
    sourceCommit: manifest.sourceCommit,
    sourceArchiveSha256: manifest.sourceArchiveSha256,
    files: Object.fromEntries(
      Object.entries(manifest.files).map(([file, { bytes, sha256 }]) => [
        file,
        { bytes, sha256 },
      ]),
    ),
  };
}

async function readManifest(
  directory: string,
): Promise<{ manifest: NativeRuntime; sha256: string } | undefined> {
  let bytes;
  try {
    bytes = await readFile(path.join(directory, NATIVE_RUNTIME_FILES));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  return {
    manifest: parseNativeRuntime(JSON.parse(bytes.toString("utf8"))),
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

// The manifest of the runtime in `directory`, or undefined when it has none.
export async function readNativeRuntime(
  directory: string,
): Promise<NativeRuntime | undefined> {
  return (await readManifest(directory))?.manifest;
}

// Records that the runtime in `directory` matches its current files.json.
export async function markNativeRuntimeVerified(
  directory: string,
  bundled = false,
): Promise<void> {
  const bytes = await readFile(path.join(directory, NATIVE_RUNTIME_FILES));
  const files = createHash("sha256").update(bytes).digest("hex");
  // Only a freshly unpacked release manifest establishes the recovery reference.
  const bundledFiles = bundled
    ? (JSON.parse(bytes.toString("utf8")) as NativeRuntime).files
    : undefined;
  const entries = bundledFiles
    ? Object.fromEntries(
        ENTRIES.filter((entry) => bundledFiles[entry]).map((entry) => [
          entry,
          bundledFiles[entry]!.sha256,
        ]),
      )
    : (await verificationRecord(directory))?.entries;
  const file = path.join(directory, NATIVE_RUNTIME_VERIFIED);
  const staged = `${file}.${process.pid}.tmp`;
  await writeFile(staged, JSON.stringify({ files, entries }));
  await rename(staged, file);
}

// Whether the runtime in `directory` was completely unpacked or checked for
// its current files.json. The record is written last, so a runtime whose
// unpacking stopped partway has none.
export async function nativeRuntimeVerified(
  directory: string,
): Promise<boolean> {
  const recorded = (await verificationRecord(directory))?.files;
  const manifest = await readManifest(directory).catch(() => undefined);
  return recorded !== undefined && recorded === manifest?.sha256;
}

async function verificationRecord(directory: string): Promise<
  | {
      files: string;
      entries?: Record<string, string>;
    }
  | undefined
> {
  try {
    const record = JSON.parse(
      await readFile(path.join(directory, NATIVE_RUNTIME_VERIFIED), "utf8"),
    ) as { files: string; entries?: Record<string, string> };
    return typeof record.files === "string" ? record : undefined;
  } catch {
    return undefined;
  }
}

async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Returns the canonical managed parent, rejecting a link in place of the release itself. */
export async function managedRuntimeParent(repo: string, home: string) {
  const release = path.basename(repo);
  if (!/^[0-9a-f]{16}$/.test(release)) return;
  const parent = await realpath(path.dirname(repo));
  const managed = path.join(home, "desktop", "source");
  if (
    parent !==
    (await realpath(managed).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    }))
  )
    return;
  if ((await lstat(repo)).isSymbolicLink())
    throw new Error(
      `Cannot replace runtime files through a linked release directory: ${repo}`,
    );
  return parent;
}

/** Saves edited release entry points before a managed checkout is retired.
 * Legacy verification records cannot identify edits to a re-hashed manifest,
 * so all four entry points are retained once for those releases. */
export async function preserveNativeRuntimeEntries(repo: string, home: string) {
  const parent = await managedRuntimeParent(repo, home);
  if (!parent) return;
  const release = path.basename(repo);
  const destination = path.join(home, "desktop", "runtime-recovery", release);
  const directory = path.join(repo, NATIVE_RUNTIME_DIRECTORY);
  const baseline = (await verificationRecord(directory))?.entries;
  const saved: string[] = [];
  for (const file of ENTRIES) {
    const location = path.join(directory, file);
    const info = await lstat(location).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    });
    if (!info?.isFile()) continue;
    // Recovery copies only files belonging to this versioned checkout.
    if (
      (await realpath(location)) !==
      path.join(parent, release, NATIVE_RUNTIME_DIRECTORY, file)
    )
      continue;
    const contents = await readFile(location);
    const actual = createHash("sha256").update(contents).digest("hex");
    if (baseline?.[file] === actual) continue;
    // Content-addressing preserves earlier edits if recovery is interrupted or retried.
    const backup = path.join(destination, file, actual);
    await mkdir(path.dirname(backup), { recursive: true, mode: 0o700 });
    await writeFile(backup, contents, { mode: 0o600 });
    saved.push(file);
  }
  if (saved.length) return { destination, files: saved };
}

// Throws unless every file the manifest lists has its size and, unless
// sizesOnly, its sha256.
export async function verifyNativeRuntime(
  directory: string,
  manifest: NativeRuntime,
  signal?: AbortSignal,
  sizesOnly = false,
  releaseEntries?: Record<string, string>,
  managed = false,
): Promise<void> {
  const entries = Object.entries(manifest.files);
  let next = 0;
  const worker = async () => {
    while (next < entries.length) {
      signal?.throwIfAborted();
      const [file, item] = entries[next++]!;
      const location = path.join(directory, ...file.split("/"));
      const info = await stat(location).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        },
      );
      const releaseHash = releaseEntries?.[file];
      if (!info?.isFile())
        throw new Error(
          `Missing Native runtime file ${file} (expected SHA-256 ${releaseHash ?? item.sha256}).`,
        );
      if (
        sizesOnly &&
        !releaseHash &&
        !(managed && ENTRIES.includes(file)) &&
        info.size === item.bytes
      )
        continue;
      const actual = await digest(location);
      if (releaseHash && actual !== releaseHash)
        throw new Error(
          `Local modifications detected in ${file} (release SHA-256 ${releaseHash}, actual ${actual}).`,
        );
      if (info.size !== item.bytes || actual !== item.sha256)
        throw new Error(
          `Local Native runtime file ${file} differs from its manifest (expected SHA-256 ${item.sha256}, actual ${actual}).`,
        );
    }
  };
  // Stop assigning files after a mismatch, then drain the active reads before
  // the caller can remove or replace this runtime directory.
  let failure: { reason: unknown } | undefined;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, entries.length) }, () =>
      worker().catch((error: unknown) => {
        next = entries.length;
        failure ??= { reason: error };
      }),
    ),
  );
  if (failure) throw failure.reason;
}

// Whether the checkout has a runtime for this computer, built from its own
// source package, that verifies. One that does not is removed, so Native
// installs the checkout's packages and runs its development servers instead.
// A matching record skips hashing dependencies; release entry hashes are checked.
export async function checkNativeRuntime(
  repo: string,
  expected: {
    target?: string;
    signal?: AbortSignal;
    managedRelease?: boolean;
    invalid?: (error: Error) => void | Promise<void>;
    // How the runtime was checked, for the install log.
    checked?: (
      how: "sizes" | "sizes_and_entries" | "hashes",
      files: number,
    ) => void;
  } = {},
): Promise<"absent" | "verified" | "removed"> {
  const directory = path.join(repo, NATIVE_RUNTIME_DIRECTORY);
  const target = expected.target ?? `${process.platform}-${process.arch}`;
  try {
    const current = await readManifest(directory);
    if (!current) return "absent";
    const { manifest, sha256 } = current;
    if (manifest.target !== target) throw new Error("another target");
    const record = await verificationRecord(directory);
    const recorded = record?.files === sha256;
    await verifyNativeRuntime(
      directory,
      manifest,
      expected.signal,
      recorded,
      record?.entries,
      expected.managedRelease,
    );
    if (!recorded)
      await markNativeRuntimeVerified(directory).catch(() => undefined);
    expected.checked?.(
      !recorded
        ? "hashes"
        : expected.managedRelease || record?.entries
          ? "sizes_and_entries"
          : "sizes",
      Object.keys(manifest.files).length,
    );
    return "verified";
  } catch (error) {
    expected.signal?.throwIfAborted();
    if (error instanceof Error) await expected.invalid?.(error);
    expected.signal?.throwIfAborted();
    await rm(directory, { recursive: true, force: true });
    return "removed";
  }
}
