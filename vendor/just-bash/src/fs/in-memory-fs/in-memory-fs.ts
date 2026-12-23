import {
  type ByteString,
  unsafeBytesFromLatin1,
  utf8ByteLength,
} from "../../encoding.js";
import { DefenseInDepthBox } from "../../security/defense-in-depth-box.js";
import { fromBuffer, getEncoding, toBuffer } from "../encoding.js";
import type {
  BufferEncoding,
  CpOptions,
  CreateExclusiveOptions,
  DirectoryEntry,
  DirentEntry,
  FileContent,
  FileEntry,
  FileInit,
  FsEntry,
  FsStat,
  IFileSystem,
  InitialFiles,
  LazyFileEntry,
  LazyFileProvider,
  MkdirOptions,
  ReadFileOptions,
  RmOptions,
  SymlinkEntry,
  WriteFileOptions,
} from "../interface.js";
import {
  DEFAULT_DIR_MODE,
  DEFAULT_FILE_MODE,
  dirname,
  isSameOrDescendantPath,
  joinPath,
  MAX_SYMLINK_DEPTH,
  normalizePath,
  resolvePath,
  SYMLINK_MODE,
  validatePath,
} from "../path-utils.js";

// Re-export for backwards compatibility
export type {
  BufferEncoding,
  FileContent,
  FileEntry,
  LazyFileEntry,
  DirectoryEntry,
  SymlinkEntry,
  FsEntry,
  FsStat,
  IFileSystem,
};

export interface FsData {
  [path: string]: FsEntry;
}

export interface InMemoryFsOptions {
  /** Aggregate materialized file bytes retained by this filesystem. */
  maxTotalBytes?: number;
}

// Text encoder for legacy string content conversion
const textEncoder = new TextEncoder();
let nextInMemoryFsInstanceId = 1;

/**
 * Type guard to check if a value is a FileInit object
 */
function isFileInit(
  value: FileContent | FileInit | LazyFileProvider,
): value is FileInit {
  return (
    typeof value === "object" &&
    value !== null &&
    !(value instanceof Uint8Array) &&
    Object.hasOwn(value, "content")
  );
}

export class InMemoryFs implements IFileSystem {
  private readonly fsInstanceId = nextInMemoryFsInstanceId++;
  private data: Map<string, FsEntry> = new Map();
  private entryIdentities = new WeakMap<FsEntry, string>();
  private nextEntryIdentity = 1;
  private readonly maxTotalBytes: number;
  private retainedBytes = 0;
  /** Number of directory entries retaining each hard-link-compatible buffer. */
  private contentReferences = new WeakMap<Uint8Array, number>();
  // (1ctx fs-children) each directory's child names, so a readdir reads its own
  // children instead of scanning every path in the tree
  private children = new Map<string, Set<string>>();
  // (1ctx fs-children) with none, a path resolves to itself without a walk
  private symlinks = 0;

  /** The one writer of `data`, keeping `children` and `symlinks` in step. */
  private store(path: string, entry: FsEntry): void {
    const previous = this.data.get(path);
    if (previous === undefined && path !== "/") {
      const slash = path.lastIndexOf("/");
      const parent = slash === 0 ? "/" : path.slice(0, slash);
      let names = this.children.get(parent);
      if (!names) {
        names = new Set();
        this.children.set(parent, names);
      }
      names.add(path.slice(slash + 1));
    }
    if (previous?.type === "symlink") this.symlinks--;
    if (entry.type === "symlink") this.symlinks++;
    this.data.set(path, entry);
  }

  private unstore(path: string): boolean {
    const previous = this.data.get(path);
    if (previous === undefined) return false;
    if (path !== "/") {
      const slash = path.lastIndexOf("/");
      const parent = slash === 0 ? "/" : path.slice(0, slash);
      const names = this.children.get(parent);
      names?.delete(path.slice(slash + 1));
      if (names?.size === 0) this.children.delete(parent);
    }
    if (previous.type === "symlink") this.symlinks--;
    return this.data.delete(path);
  }

  private materializedContent(entry: FsEntry | undefined): FileContent | null {
    return entry?.type === "file" && "content" in entry ? entry.content : null;
  }

  private storedByteLength(content: FileContent | null): number {
    if (content === null) return 0;
    return content instanceof Uint8Array
      ? content.byteLength
      : utf8ByteLength(content);
  }

  private wouldReleaseBytes(entry: FsEntry | undefined): number {
    const content = this.materializedContent(entry);
    if (content === null) return 0;
    if (!(content instanceof Uint8Array)) return this.storedByteLength(content);
    return this.contentReferences.get(content) === 1 ? content.byteLength : 0;
  }

  /**
   * Check a newly allocated, unique file body before creating its buffer.
   * Replacing the final reference to an old body credits those bytes.
   */
  private assertCanAllocate(path: string, prospectiveBytes: number): void {
    const releasedBytes = this.wouldReleaseBytes(this.data.get(path));
    if (
      !Number.isSafeInteger(prospectiveBytes) ||
      prospectiveBytes < 0 ||
      prospectiveBytes > this.maxTotalBytes - this.retainedBytes + releasedBytes
    ) {
      throw new Error(
        `ENOSPC: in-memory filesystem byte limit exceeded (${this.maxTotalBytes} bytes)`,
      );
    }
  }

  /** Replace one path while updating retained storage in constant time. */
  private setEntry(path: string, entry: FsEntry): void {
    const previous = this.data.get(path);
    const previousContent = this.materializedContent(previous);
    const nextContent = this.materializedContent(entry);

    if (previousContent === nextContent) {
      this.store(path, entry);
      return;
    }

    const releasedBytes = this.wouldReleaseBytes(previous);
    const addedBytes =
      nextContent instanceof Uint8Array
        ? this.contentReferences.has(nextContent)
          ? 0
          : nextContent.byteLength
        : this.storedByteLength(nextContent);
    if (addedBytes > this.maxTotalBytes - this.retainedBytes + releasedBytes) {
      throw new Error(
        `ENOSPC: in-memory filesystem byte limit exceeded (${this.maxTotalBytes} bytes)`,
      );
    }

    if (previousContent instanceof Uint8Array) {
      const references = this.contentReferences.get(previousContent) ?? 0;
      if (references <= 1) this.contentReferences.delete(previousContent);
      else this.contentReferences.set(previousContent, references - 1);
    }
    if (nextContent instanceof Uint8Array) {
      this.contentReferences.set(
        nextContent,
        (this.contentReferences.get(nextContent) ?? 0) + 1,
      );
    }
    this.retainedBytes += addedBytes - releasedBytes;
    this.store(path, entry);
  }

  private deleteEntry(path: string): boolean {
    const entry = this.data.get(path);
    if (!entry) return false;
    const content = this.materializedContent(entry);
    const releasedBytes = this.wouldReleaseBytes(entry);
    if (content instanceof Uint8Array) {
      const references = this.contentReferences.get(content) ?? 0;
      if (references <= 1) this.contentReferences.delete(content);
      else this.contentReferences.set(content, references - 1);
    }
    this.retainedBytes -= releasedBytes;
    return this.unstore(path);
  }

  private contentByteLength(
    content: FileContent,
    encoding?: BufferEncoding,
  ): number {
    if (content instanceof Uint8Array) return content.byteLength;
    if (encoding === "hex") return Math.floor(content.length / 2);
    if (encoding === "base64") {
      const padding = content.endsWith("==")
        ? 2
        : content.endsWith("=")
          ? 1
          : 0;
      return Math.max(0, Math.floor((content.length * 3) / 4) - padding);
    }
    if (encoding === "binary" || encoding === "latin1") return content.length;
    return utf8ByteLength(content);
  }

  private identityFor(entry: FsEntry): string {
    let identity = this.entryIdentities.get(entry);
    if (!identity) {
      identity = `memfs:${this.fsInstanceId}:${this.nextEntryIdentity++}`;
      this.entryIdentities.set(entry, identity);
    }
    return identity;
  }

  constructor(initialFiles?: InitialFiles, options: InMemoryFsOptions = {}) {
    this.maxTotalBytes = options.maxTotalBytes ?? 1024 * 1024 * 1024;
    if (!Number.isSafeInteger(this.maxTotalBytes) || this.maxTotalBytes < 0) {
      throw new Error("InMemoryFs: invalid maxTotalBytes");
    }
    // Create root directory
    this.store("/", {
      type: "directory",
      mode: DEFAULT_DIR_MODE,
      mtime: new Date(),
    });

    if (initialFiles) {
      for (const [path, value] of Object.entries(initialFiles)) {
        if (typeof value === "function") {
          // Lazy file - store provider function, called on first read
          this.writeFileLazy(path, value);
        } else if (isFileInit(value)) {
          // Extended init with metadata
          this.writeFileSync(path, value.content, undefined, {
            mode: value.mode,
            mtime: value.mtime,
          });
        } else {
          // Simple content
          this.writeFileSync(path, value);
        }
      }
    }
  }

  private ensureParentDirs(path: string): void {
    const dir = dirname(path);
    if (dir === "/") return;

    const existing = this.data.get(dir);
    if (existing) {
      if (existing.type === "file") {
        throw new Error(`ENOTDIR: not a directory, mkdir '${dir}'`);
      }
      return;
    }

    this.ensureParentDirs(dir);
    this.store(dir, {
      type: "directory",
      mode: DEFAULT_DIR_MODE,
      mtime: new Date(),
    });
  }

  // Sync method for writing files
  writeFileSync(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
    metadata?: { mode?: number; mtime?: Date },
  ): void {
    validatePath(path, "write");
    if (path.endsWith("/")) {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    // (1ctx fs-links) open follows every link, the last one too, so a write
    // through a linked folder or a link to a file lands at its target
    const normalized = this.resolveComponents(path, true, "open");
    if (this.data.get(normalized)?.type === "directory") {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    this.ensureParentDirs(normalized);

    // Store content - convert to Uint8Array for internal storage
    const encoding = getEncoding(options);
    this.assertCanAllocate(
      normalized,
      this.contentByteLength(content, encoding),
    );
    const buffer = toBuffer(content, encoding);

    this.setEntry(normalized, {
      type: "file",
      content: buffer,
      mode: metadata?.mode ?? DEFAULT_FILE_MODE,
      mtime: metadata?.mtime ?? new Date(),
    });
  }

  /**
   * Store a lazy file entry whose content is provided by a function on first read.
   * Writing to the path replaces the lazy entry, so the function is never called.
   */
  writeFileLazy(
    path: string,
    lazy: () => string | Uint8Array | Promise<string | Uint8Array>,
    metadata?: { mode?: number; mtime?: Date },
  ): void {
    validatePath(path, "write");
    // (1ctx fs-links) as writeFileSync
    const normalized = this.resolveComponents(path, true, "open");
    this.ensureParentDirs(normalized);

    this.setEntry(normalized, {
      type: "file",
      lazy,
      mode: metadata?.mode ?? DEFAULT_FILE_MODE,
      mtime: metadata?.mtime ?? new Date(),
    });
  }

  /**
   * Materialize a lazy file entry, replacing it with a concrete FileEntry.
   * Returns the materialized FileEntry.
   */
  private async materializeLazy(
    path: string,
    entry: LazyFileEntry,
  ): Promise<FileEntry> {
    // Providers are host-supplied code; without the trusted scope, real
    // async I/O would trip the sandbox blocked-globals traps.
    const content = await DefenseInDepthBox.runTrustedAsync(async () =>
      entry.lazy(),
    );
    const buffer =
      typeof content === "string" ? textEncoder.encode(content) : content;
    const materialized: FileEntry = {
      type: "file",
      content: buffer,
      mode: entry.mode,
      mtime: entry.mtime,
    };
    // If the lazy entry was deleted or replaced while the async provider was
    // running, do not resurrect or clobber the newer filesystem state.
    if (this.data.get(path) !== entry) {
      if (buffer.byteLength > this.maxTotalBytes) {
        throw new Error(
          `ENOSPC: in-memory filesystem byte limit exceeded (${this.maxTotalBytes} bytes)`,
        );
      }
      return materialized;
    }
    this.assertCanAllocate(path, buffer.byteLength);
    this.setEntry(path, materialized);
    return materialized;
  }

  // Async public API
  async readFile(
    path: string,
    options?: ReadFileOptions | BufferEncoding,
  ): Promise<string> {
    const buffer = await this.readFileBuffer(path);
    const encoding = getEncoding(options);
    return fromBuffer(buffer, encoding);
  }

  async readFileBytes(path: string): Promise<ByteString> {
    const buffer = await this.readFileBuffer(path);
    return unsafeBytesFromLatin1(fromBuffer(buffer, "binary"));
  }

  async readFileBuffer(path: string): Promise<Uint8Array> {
    validatePath(path, "open");
    // Resolve all symlinks in the path (including intermediate components)
    const resolvedPath = this.resolvePathWithSymlinks(path);
    const entry = this.data.get(resolvedPath);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, open '${path}'`);
    }
    if (entry.type !== "file") {
      throw new Error(
        `EISDIR: illegal operation on a directory, read '${path}'`,
      );
    }

    // Materialize lazy files on first read
    if ("lazy" in entry) {
      const materialized = await this.materializeLazy(resolvedPath, entry);
      return materialized.content instanceof Uint8Array
        ? materialized.content
        : textEncoder.encode(materialized.content);
    }

    // Return content as Uint8Array
    if (entry.content instanceof Uint8Array) {
      return entry.content;
    }
    // Legacy string content - convert to Uint8Array
    return textEncoder.encode(entry.content);
  }

  async writeFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    this.writeFileSync(path, content, options);
  }

  async appendFile(
    path: string,
    content: FileContent,
    options?: WriteFileOptions | BufferEncoding,
  ): Promise<void> {
    validatePath(path, "append");
    if (path.endsWith("/")) {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    // (1ctx fs-links) as writeFileSync
    const normalized = this.resolveComponents(path, true, "open");
    const existing = this.data.get(normalized);

    if (existing && existing.type === "directory") {
      throw new Error(
        `EISDIR: illegal operation on a directory, write '${path}'`,
      );
    }
    if (existing && existing.type === "symlink") {
      try {
        const resolved = this.resolvePathWithSymlinks(normalized);
        if (this.data.get(resolved)?.type === "directory") {
          throw new Error(
            `EISDIR: illegal operation on a directory, write '${path}'`,
          );
        }
      } catch (e) {
        if ((e as Error).message?.startsWith("EISDIR:")) {
          throw e;
        }
      }
    }

    const encoding = getEncoding(options);
    const newByteLength = this.contentByteLength(content, encoding);

    if (existing?.type === "file") {
      // Materialize lazy files before appending
      let materialized = existing;
      if ("lazy" in materialized) {
        materialized = await this.materializeLazy(normalized, materialized);
      }

      // Get existing content as buffer
      const existingBuffer =
        "content" in materialized && materialized.content instanceof Uint8Array
          ? materialized.content
          : textEncoder.encode(
              "content" in materialized ? (materialized.content as string) : "",
            );

      this.assertCanAllocate(
        normalized,
        existingBuffer.byteLength + newByteLength,
      );
      const newBuffer = toBuffer(content, encoding);

      // Concatenate buffers
      const combined = new Uint8Array(existingBuffer.length + newBuffer.length);
      combined.set(existingBuffer);
      combined.set(newBuffer, existingBuffer.length);

      this.setEntry(normalized, {
        type: "file",
        content: combined,
        mode: materialized.mode,
        mtime: new Date(),
      });
    } else {
      this.writeFileSync(normalized, content, options);
    }
  }

  async exists(path: string): Promise<boolean> {
    if (path.includes("\0")) {
      return false;
    }
    try {
      const resolvedPath = this.resolvePathWithSymlinks(path);
      return this.data.has(resolvedPath);
    } catch {
      // Path resolution failed (e.g., broken symlink in path)
      return false;
    }
  }

  async stat(path: string): Promise<FsStat> {
    validatePath(path, "stat");
    // Resolve all symlinks in the path (including intermediate components)
    const resolvedPath = this.resolvePathWithSymlinks(path);
    let entry = this.data.get(resolvedPath);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, stat '${path}'`);
    }

    // Materialize lazy files to get accurate size
    if (entry.type === "file" && "lazy" in entry) {
      entry = await this.materializeLazy(resolvedPath, entry);
    }

    // Calculate size: for files, it's the byte length; for directories, it's 0
    let size = 0;
    if (entry.type === "file" && "content" in entry && entry.content) {
      if (entry.content instanceof Uint8Array) {
        size = entry.content.length;
      } else {
        // Legacy string content - calculate byte length
        size = textEncoder.encode(entry.content).length;
      }
    }

    return {
      isFile: entry.type === "file",
      isDirectory: entry.type === "directory",
      isSymbolicLink: false, // stat follows symlinks, so this is always false
      mode: entry.mode,
      size,
      mtime: entry.mtime || new Date(),
      identity: this.identityFor(entry),
    };
  }

  async lstat(path: string): Promise<FsStat> {
    validatePath(path, "lstat");
    // Resolve intermediate symlinks but NOT the final component
    const resolvedPath = this.resolveIntermediateSymlinks(path);
    let entry = this.data.get(resolvedPath);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, lstat '${path}'`);
    }

    // For symlinks, return symlink info (don't follow)
    if (entry.type === "symlink") {
      return {
        isFile: false,
        isDirectory: false,
        isSymbolicLink: true,
        mode: entry.mode,
        size: entry.target.length,
        mtime: entry.mtime || new Date(),
      };
    }

    // Materialize lazy files to get accurate size
    if (entry.type === "file" && "lazy" in entry) {
      entry = await this.materializeLazy(resolvedPath, entry);
    }

    // Calculate size: for files, it's the byte length; for directories, it's 0
    let size = 0;
    if (entry.type === "file" && "content" in entry && entry.content) {
      if (entry.content instanceof Uint8Array) {
        size = entry.content.length;
      } else {
        // Legacy string content - calculate byte length
        size = textEncoder.encode(entry.content).length;
      }
    }

    return {
      isFile: entry.type === "file",
      isDirectory: entry.type === "directory",
      isSymbolicLink: false,
      mode: entry.mode,
      size,
      mtime: entry.mtime || new Date(),
      identity: this.identityFor(entry),
    };
  }

  // (1ctx fs-links) whether a path names a folder once every link is followed
  private isDirectoryBehind(path: string): boolean {
    try {
      return (
        this.data.get(this.resolveComponents(path, true, "stat"))?.type ===
        "directory"
      );
    } catch {
      return false;
    }
  }

  /**
   * Resolve symlinks in intermediate path components only (not the final component).
   * Used by lstat which should not follow the final symlink.
   */
  private resolveIntermediateSymlinks(path: string): string {
    return this.resolveComponents(path, false, "lstat");
  }

  /**
   * Resolve all symlinks in a path, including intermediate components.
   * For example: /home/user/linkdir/file.txt where linkdir is a symlink to "subdir"
   * would resolve to /home/user/subdir/file.txt
   */
  private resolvePathWithSymlinks(path: string): string {
    return this.resolveComponents(path, true, "open");
  }

  /**
   * (1ctx rm) Resolve a path one component at a time, as the kernel does: a
   * link's target goes in front of the components still to resolve, so a
   * target through another link resolves too, and `..` after a link climbs
   * from where the link led. One count of links for the whole path, as
   * MAX_SYMLINK_DEPTH; `followLast` false leaves the last name as it is.
   */
  private resolveComponents(
    path: string,
    followLast: boolean,
    operation: string,
  ): string {
    const normalized = normalizePath(path);
    if (normalized === "/") return "/";
    // (1ctx fs-children) no symlink in the tree, nothing to resolve
    if (this.symlinks === 0) return normalized;

    // the components still to resolve, the next one last
    const rest = normalized.slice(1).split("/").reverse();
    let resolved = "";
    let links = 0;
    while (rest.length > 0) {
      const part = rest.pop() as string;
      if (part === "" || part === ".") continue;
      if (part === "..") {
        resolved = resolved.slice(0, resolved.lastIndexOf("/"));
        continue;
      }
      const candidate = `${resolved}/${part}`;
      const entry = this.data.get(candidate);
      if (entry?.type === "symlink" && (followLast || rest.length > 0)) {
        if (++links > MAX_SYMLINK_DEPTH) {
          throw new Error(
            `ELOOP: too many levels of symbolic links, ${operation} '${path}'`,
          );
        }
        if (entry.target.startsWith("/")) resolved = "";
        const parts = entry.target.split("/");
        for (let index = parts.length - 1; index >= 0; index--) {
          rest.push(parts[index]);
        }
        continue;
      }
      resolved = candidate;
    }
    return resolved === "" ? "/" : resolved;
  }

  async mkdir(path: string, options?: MkdirOptions): Promise<void> {
    this.mkdirSync(path, options);
  }

  /**
   * Atomically create a private file or directory that must not already
   * exist. Execution is single-threaded, so the existence check and the
   * insert cannot be interleaved; `this.data` is keyed by normalized path, so
   * a symlink occupying the name is seen as a collision rather than followed.
   */
  async createExclusive(
    path: string,
    options: CreateExclusiveOptions,
  ): Promise<void> {
    const syscall = options.directory ? "mkdir" : "open";
    validatePath(path, options.directory ? "mkdir" : "write");
    const normalized = normalizePath(path);

    // Resolve symlinks in the parent, but never in the final component: a
    // symlinked temp directory must work, while a symlink occupying the name
    // itself is a collision rather than a target to create through. Storing
    // under the unresolved key would create an entry that every subsequent
    // lookup — which does resolve — could not find.
    const parent = dirname(normalized);
    const resolvedParent =
      parent === "/" ? "/" : this.resolvePathWithSymlinks(parent);
    const target = joinPath(
      resolvedParent,
      normalized.slice(normalized.lastIndexOf("/") + 1),
    );

    if (this.data.has(target)) {
      throw new Error(`EEXIST: file already exists, ${syscall} '${path}'`);
    }

    if (resolvedParent !== "/") {
      const parentEntry = this.data.get(resolvedParent);
      if (!parentEntry) {
        throw new Error(
          `ENOENT: no such file or directory, ${syscall} '${path}'`,
        );
      }
      if (parentEntry.type !== "directory") {
        throw new Error(`ENOTDIR: not a directory, ${syscall} '${path}'`);
      }
    }

    if (options.directory) {
      this.setEntry(target, {
        type: "directory",
        mode: options.mode,
        mtime: new Date(),
      });
      return;
    }

    this.assertCanAllocate(target, 0);
    this.setEntry(target, {
      type: "file",
      content: new Uint8Array(0),
      mode: options.mode,
      mtime: new Date(),
    });
  }

  /**
   * Synchronous version of mkdir
   */
  mkdirSync(path: string, options?: MkdirOptions): void {
    validatePath(path, "mkdir");
    // (1ctx fs-links) through linked folders above, never the last name
    const normalized = this.resolveComponents(path, false, "mkdir");

    if (this.data.has(normalized)) {
      const entry = this.data.get(normalized);
      if (entry?.type === "file") {
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      // (1ctx fs-links) -p stands on a link to a folder, as mkdir -p does
      if (entry?.type === "symlink") {
        if (options?.recursive && this.isDirectoryBehind(normalized)) return;
        throw new Error(`EEXIST: file already exists, mkdir '${path}'`);
      }
      // Directory already exists
      if (!options?.recursive) {
        throw new Error(`EEXIST: directory already exists, mkdir '${path}'`);
      }
      return; // With -p, silently succeed if directory exists
    }

    const parent = dirname(normalized);
    if (parent !== "/") {
      const parentEntry = this.data.get(parent);
      if (!parentEntry) {
        if (options?.recursive) {
          this.mkdirSync(parent, { recursive: true });
        } else {
          throw new Error(`ENOENT: no such file or directory, mkdir '${path}'`);
        }
      } else if (parentEntry.type !== "directory") {
        let parentIsDir = false;
        if (parentEntry.type === "symlink") {
          try {
            const resolvedParent = this.resolvePathWithSymlinks(parent);
            parentIsDir = this.data.get(resolvedParent)?.type === "directory";
          } catch {
            parentIsDir = false;
          }
        }
        if (!parentIsDir) {
          throw new Error(`ENOTDIR: not a directory, mkdir '${path}'`);
        }
      }
    }

    this.store(normalized, {
      type: "directory",
      mode: DEFAULT_DIR_MODE,
      mtime: new Date(),
    });
  }

  async readdir(path: string): Promise<string[]> {
    const entries = await this.readdirWithFileTypes(path);
    return entries.map((e) => e.name);
  }

  async readdirWithFileTypes(path: string): Promise<DirentEntry[]> {
    validatePath(path, "scandir");
    // (1ctx rm) every link on the way, the last included, one component at
    // a time, so a folder under or behind a linked folder is read
    let normalized: string;
    try {
      normalized = this.resolveComponents(path, true, "scandir");
    } catch (error) {
      throw error instanceof Error && error.message.startsWith("ELOOP")
        ? new Error(
            `ELOOP: too many levels of symbolic links, scandir '${path}'`,
          )
        : error;
    }
    const entry = this.data.get(normalized);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, scandir '${path}'`);
    }
    if (entry.type !== "directory") {
      throw new Error(`ENOTDIR: not a directory, scandir '${path}'`);
    }

    const entries: DirentEntry[] = [];
    // (1ctx fs-children) the directory's own children, not a scan of every path
    for (const name of this.children.get(normalized) ?? []) {
      const fsEntry = this.data.get(joinPath(normalized, name));
      if (!fsEntry) continue;
      entries.push({
        name,
        isFile: fsEntry.type === "file",
        isDirectory: fsEntry.type === "directory",
        isSymbolicLink: fsEntry.type === "symlink",
      });
    }

    // Sort using default string comparison (case-sensitive) to match readdir behavior
    return entries.sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  }

  async rm(path: string, options?: RmOptions): Promise<void> {
    validatePath(path, "rm");
    // (1ctx rm) through linked folders above, never the last name, as unlink
    const normalized = this.resolveIntermediateSymlinks(path);
    if (normalized === "/") {
      throw new Error(`EACCES: permission denied, rm '${path}'`);
    }
    const entry = this.data.get(normalized);

    if (!entry) {
      if (options?.force) return;
      throw new Error(`ENOENT: no such file or directory, rm '${path}'`);
    }

    if (entry.type === "directory") {
      const children = await this.readdir(normalized);
      if (children.length > 0) {
        if (!options?.recursive) {
          throw new Error(`ENOTEMPTY: directory not empty, rm '${path}'`);
        }
        // (1ctx rm) an iterative post-order walk: a deep tree never grows
        // the call stack, and a link inside is removed, never followed
        const stack = [{ path: normalized, listed: false }];
        while (stack.length > 0) {
          const top = stack[stack.length - 1];
          if (this.data.get(top.path)?.type === "directory" && !top.listed) {
            top.listed = true;
            for (const child of await this.readdir(top.path)) {
              stack.push({ path: joinPath(top.path, child), listed: false });
            }
            continue;
          }
          stack.pop();
          if (top.path !== normalized) this.deleteEntry(top.path);
        }
      }
    }

    this.deleteEntry(normalized);
  }

  async cp(src: string, dest: string, options?: CpOptions): Promise<void> {
    validatePath(src, "cp");
    validatePath(dest, "cp");
    // (1ctx fs-links) through linked folders above; a file copied onto a
    // link to a file is written through it
    const srcNorm = this.resolveComponents(src, false, "cp");
    const srcEntry = this.data.get(srcNorm);

    if (!srcEntry) {
      throw new Error(`ENOENT: no such file or directory, cp '${src}'`);
    }
    let destNorm = this.resolveComponents(dest, false, "cp");
    if (
      srcEntry.type === "file" &&
      this.data.get(destNorm)?.type === "symlink"
    ) {
      const through = this.resolveComponents(dest, true, "cp");
      if (this.data.get(through)?.type === "file") destNorm = through;
    }
    if (srcNorm === destNorm) {
      throw new Error(`EINVAL: cannot copy '${src}' onto itself, '${dest}'`);
    }

    if (srcEntry.type === "file") {
      if (this.data.get(destNorm)?.type === "directory") {
        throw new Error(
          `EISDIR: illegal operation on a directory, cp '${dest}'`,
        );
      }
      this.ensureParentDirs(destNorm);
      // Deep copy: create a new Uint8Array to avoid sharing the buffer reference
      if ("content" in srcEntry) {
        const sourceBytes =
          srcEntry.content instanceof Uint8Array
            ? srcEntry.content.byteLength
            : textEncoder.encode(srcEntry.content).byteLength;
        this.assertCanAllocate(destNorm, sourceBytes);
        const contentCopy =
          srcEntry.content instanceof Uint8Array
            ? new Uint8Array(srcEntry.content)
            : srcEntry.content;
        this.setEntry(destNorm, { ...srcEntry, content: contentCopy });
      } else {
        // Lazy file - copy the lazy reference (will be materialized on read)
        this.setEntry(destNorm, { ...srcEntry });
      }
    } else if (srcEntry.type === "symlink") {
      if (this.data.get(destNorm)?.type === "directory") {
        throw new Error(
          `EISDIR: illegal operation on a directory, cp '${dest}'`,
        );
      }
      // Copy the symlink itself (not its target). Use setEntry so overwriting
      // an existing file properly releases its retained quota bytes.
      this.ensureParentDirs(destNorm);
      this.setEntry(destNorm, { ...srcEntry });
    } else if (srcEntry.type === "directory") {
      if (!options?.recursive) {
        throw new Error(`EISDIR: is a directory, cp '${src}'`);
      }
      if (isSameOrDescendantPath(srcNorm, destNorm)) {
        throw new Error(`EINVAL: cannot copy '${src}' into itself, '${dest}'`);
      }
      await this.mkdir(destNorm, { recursive: true });
      const children = await this.readdir(srcNorm);
      for (const child of children) {
        const srcChild = joinPath(srcNorm, child);
        const destChild = joinPath(destNorm, child);
        await this.cp(srcChild, destChild, options);
      }
    }
  }

  async mv(src: string, dest: string): Promise<void> {
    validatePath(src, "mv");
    validatePath(dest, "mv");
    // (1ctx fs-links) rename: through linked folders above, never the last
    const srcNorm = this.resolveComponents(src, false, "mv");
    const destNorm = this.resolveComponents(dest, false, "mv");
    if (srcNorm === destNorm) return;

    const source = this.data.get(srcNorm);
    if (!source) {
      throw new Error(`ENOENT: no such file or directory, mv '${src}'`);
    }
    if (
      source.type === "directory" &&
      isSameOrDescendantPath(srcNorm, destNorm)
    ) {
      throw new Error(`EINVAL: cannot move '${src}' into itself, '${dest}'`);
    }

    if (source.type === "directory") {
      await this.mkdir(destNorm, { recursive: true });
      const children = await this.readdir(srcNorm);
      for (const child of children) {
        await this.mv(joinPath(srcNorm, child), joinPath(destNorm, child));
      }
      this.deleteEntry(srcNorm);
      return;
    }

    if (this.data.get(destNorm)?.type === "directory") {
      throw new Error(`EISDIR: illegal operation on a directory, mv '${dest}'`);
    }
    this.ensureParentDirs(destNorm);
    // Reuse the same body while the old path still retains it. The accounting
    // helper therefore sees an existing reference and a rename never needs
    // temporary capacity equal to the file size.
    this.setEntry(destNorm, source);
    this.deleteEntry(srcNorm);
  }

  // Get all paths (useful for debugging/glob)
  getAllPaths(): string[] {
    return Array.from(this.data.keys());
  }

  resolvePath(base: string, path: string): string {
    return resolvePath(base, path);
  }

  // Change file/directory permissions
  async chmod(path: string, mode: number): Promise<void> {
    validatePath(path, "chmod");
    // (1ctx fs-links) chmod follows every link, the last one too
    const normalized = this.resolveComponents(path, true, "chmod");
    const entry = this.data.get(normalized);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, chmod '${path}'`);
    }

    entry.mode = mode;
  }

  // Create a symbolic link
  async symlink(target: string, linkPath: string): Promise<void> {
    validatePath(target, "symlink");
    validatePath(linkPath, "symlink");
    // (1ctx fs-links) through linked folders above, never the last name
    const normalized = this.resolveComponents(linkPath, false, "symlink");

    if (this.data.has(normalized)) {
      throw new Error(`EEXIST: file already exists, symlink '${linkPath}'`);
    }

    this.ensureParentDirs(normalized);
    this.setEntry(normalized, {
      type: "symlink",
      target,
      mode: SYMLINK_MODE,
      mtime: new Date(),
    });
  }

  // Create a hard link
  async link(existingPath: string, newPath: string): Promise<void> {
    validatePath(existingPath, "link");
    validatePath(newPath, "link");
    // (1ctx fs-links) through linked folders above, never the last name
    const existingNorm = this.resolveComponents(existingPath, false, "link");
    const newNorm = this.resolveComponents(newPath, false, "link");

    const entry = this.data.get(existingNorm);
    if (!entry) {
      throw new Error(
        `ENOENT: no such file or directory, link '${existingPath}'`,
      );
    }

    if (entry.type !== "file") {
      throw new Error(`EPERM: operation not permitted, link '${existingPath}'`);
    }

    if (this.data.has(newNorm)) {
      throw new Error(`EEXIST: file already exists, link '${newPath}'`);
    }

    // Materialize lazy files before creating a hard link
    let resolved = entry;
    if ("lazy" in resolved) {
      resolved = await this.materializeLazy(existingNorm, resolved);
    }

    this.ensureParentDirs(newNorm);
    // For hard links, we create a copy (simulating inode sharing)
    // In a real fs, they'd share the same inode
    const linkedEntry: FileEntry = {
      type: "file",
      content: (resolved as FileEntry).content,
      mode: resolved.mode,
      mtime: resolved.mtime,
    };
    this.entryIdentities.set(linkedEntry, this.identityFor(resolved));
    this.setEntry(newNorm, linkedEntry);
  }

  // Read the target of a symbolic link
  async readlink(path: string): Promise<string> {
    validatePath(path, "readlink");
    // (1ctx fs-links) through linked folders above, never the last name
    const normalized = this.resolveComponents(path, false, "readlink");
    const entry = this.data.get(normalized);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, readlink '${path}'`);
    }

    if (entry.type !== "symlink") {
      throw new Error(`EINVAL: invalid argument, readlink '${path}'`);
    }

    return entry.target;
  }

  /**
   * Resolve all symlinks in a path to get the canonical physical path.
   * This is equivalent to POSIX realpath().
   */
  async realpath(path: string): Promise<string> {
    validatePath(path, "realpath");
    // resolvePathWithSymlinks already resolves all symlinks
    const resolved = this.resolvePathWithSymlinks(path);

    // Verify the path exists
    if (!this.data.has(resolved)) {
      throw new Error(`ENOENT: no such file or directory, realpath '${path}'`);
    }

    return resolved;
  }

  /**
   * Set access and modification times of a file
   * @param path - The file path
   * @param _atime - Access time (ignored, kept for API compatibility)
   * @param mtime - Modification time
   */
  async utimes(path: string, _atime: Date, mtime: Date): Promise<void> {
    validatePath(path, "utimes");
    const normalized = normalizePath(path);
    const resolved = this.resolvePathWithSymlinks(normalized);
    const entry = this.data.get(resolved);

    if (!entry) {
      throw new Error(`ENOENT: no such file or directory, utimes '${path}'`);
    }

    // Update mtime on the entry
    entry.mtime = mtime;
  }
}
