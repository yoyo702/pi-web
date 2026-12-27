import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import { findProjectFiles } from "@/lib/project-file-reference";
import {
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
  isWindowsAbsolutePath,
} from "@/lib/file-access";
import { buildEntriesFromFiles, filterFileEntries, type FileIndexEntry } from "@/lib/file-fuzzy";
import { searchFileContent } from "@/lib/file-content-search";
import { errorResponse } from "@/lib/http-error";
import { createSharedTasks, listWithGit, listWithWalk, type FileListing } from "@/lib/file-index-listing";

/** Cap on the plain (no-query) response used as the client-side index */
const MAX_FILES = 5000;
const MAX_QUERY_LENGTH = 500;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX_ENTRIES = 20;

interface CacheEntry {
  listing: FileListing;
  /** Derived lazily on the first ?q= search against this listing */
  entries?: FileIndexEntry[];
  expiresAt: number;
}

// Per-cwd cache and running listings on globalThis so they survive Next.js
// hot-reload; the @ menu re-requests on every open and searches on every
// keystroke, so listings must not be recomputed within a short window.
declare global {
  var __piFileIndexCache: Map<string, CacheEntry> | undefined;
  var __piFileIndexBuilds: ReturnType<typeof createSharedTasks<FileListing>> | undefined;
}

function getIndexCache(): Map<string, CacheEntry> {
  if (!globalThis.__piFileIndexCache) globalThis.__piFileIndexCache = new Map();
  return globalThis.__piFileIndexCache;
}

function getIndexBuilds() {
  globalThis.__piFileIndexBuilds ??= createSharedTasks<FileListing>();
  return globalThis.__piFileIndexBuilds;
}

// GET /api/file-index?cwd=/abs/path[&q=query][&includeIgnored=1]
// Without q: { files: string[] (relative to cwd, capped at MAX_FILES),
// truncated: boolean } — the client-side index for local filtering.
// With progress=1: { indexing: boolean, files: number } for a listing still
// being built (for "Indexing… N files"); the listing stops once every request
// waiting for it is canceled.
// With q: { matches: { path, isDir }[] } — ranked against the FULL listing so
// repos larger than MAX_FILES still find deep files (cap applied after
// matching, like the TUI passing the query to fd).
// Guarded by the same allow-list as /api/files.
export async function GET(req: NextRequest) {
  try {
    const cwd = req.nextUrl.searchParams.get("cwd")?.trim() ?? "";
    if (!cwd || (!cwd.startsWith("/") && !isWindowsAbsolutePath(cwd))) {
      return NextResponse.json({ error: "cwd must be an absolute path" }, { status: 400 });
    }
    const query = req.nextUrl.searchParams.get("q")?.slice(0, MAX_QUERY_LENGTH) ?? "";
    const includeIgnored = req.nextUrl.searchParams.get("includeIgnored") === "1";

    const allowedRoots = await getAllowedFileRoots();
    if (!isFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    let stat: fs.Stats;
    try {
      stat = fs.statSync(cwd);
    } catch {
      return NextResponse.json({ error: "Directory not found" }, { status: 404 });
    }
    if (!stat.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }
    if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    const basename = req.nextUrl.searchParams.get("basename");
    if (basename !== null) {
      const result = await findProjectFiles(cwd, basename, req.signal);
      return result ? NextResponse.json(result) : NextResponse.json({ error: "Invalid filename" }, { status: 400 });
    }

    const contentQuery = req.nextUrl.searchParams.get("contentQuery")?.slice(0, MAX_QUERY_LENGTH) ?? "";
    if (contentQuery) {
      return NextResponse.json({ matches: await searchFileContent(cwd, contentQuery, req.signal) });
    }

    const cache = getIndexCache();
    const cacheKey = `${cwd}\0${includeIgnored ? "all" : "default"}`;
    if (req.nextUrl.searchParams.get("progress") === "1") {
      const files = getIndexBuilds().progress(cacheKey);
      return NextResponse.json({ indexing: files !== null, files: files ?? 0 });
    }
    let cached = cache.get(cacheKey);
    if (!cached || cached.expiresAt <= Date.now()) {
      // Git's exclude rules intentionally hide generated output. When the user
      // opts in, walk the tree instead so ignored output such as dist is
      // searchable too (while still excluding .git and node_modules).
      const listing = await getIndexBuilds().run(cacheKey, async (signal, report) => {
        const options = { signal, onProgress: report };
        return includeIgnored
          ? listWithWalk(cwd, true, options)
          : (await listWithGit(cwd, options)) ?? listWithWalk(cwd, false, options);
      }, req.signal);
      const now = Date.now();
      for (const [key, entry] of cache) {
        if (entry.expiresAt <= now) cache.delete(key);
      }
      if (cache.size >= CACHE_MAX_ENTRIES) cache.clear();
      cached = { listing, expiresAt: now + CACHE_TTL_MS };
      cache.set(cacheKey, cached);
    }

    if (query) {
      cached.entries ??= buildEntriesFromFiles(cached.listing.files);
      return NextResponse.json({ matches: filterFileEntries(cached.entries, query) });
    }

    const { files, hardTruncated } = cached.listing;
    return NextResponse.json({
      files: files.slice(0, MAX_FILES),
      truncated: hardTruncated || files.length > MAX_FILES,
    });
  } catch (error) {
    // The browser canceled the search; nobody reads this answer, and it is not a server failure.
    if (req.signal.aborted) return new NextResponse(null, { status: 499 });
    return errorResponse(error);
  }
}
