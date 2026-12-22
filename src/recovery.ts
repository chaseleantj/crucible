import { cp, mkdir, mkdtemp } from "node:fs/promises";
import { join, relative } from "node:path";
import type { GuestMemory } from "./harbor.js";
import { writeJson } from "./json.js";
import { errorMessage, UserError } from "./errors.js";

/** Beside a producer's logs: what the last collection left out of its output. */
export const COLLECTION_FILE = "collection.json";
/** In the same place: the guest's files, when they arrived but could not be unpacked. */
export const UNCOLLECTED_FILE = "uncollected.tar";

/** Keep failed work outside the disposable workspace, including across relaunches. */
export async function collectAgentOutput(
  session: { collect(path: string, keep: string): Promise<string[] | void> },
  directory: string,
  logDir: string,
  path: string,
  failure?: { error: string; memory?: GuestMemory },
): Promise<string[]> {
  // Record the diagnosis even when the VM can no longer return its files.
  let recovery: string | undefined;
  if (failure) {
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    recovery = await mkdtemp(join(logDir, "recovery-"));
    await writeJson(join(recovery, "failure.json"), { ...failure, collected: false });
  }
  try {
    const omitted = (await session.collect(path, join(logDir, UNCOLLECTED_FILE))) ?? [];
    if (recovery) {
      const source = join(directory, path);
      await cp(source, join(recovery, "output"), {
        recursive: true,
        dereference: false,
        verbatimSymlinks: true,
        // Judge workspaces also contain host runtime configuration and frozen inputs.
        filter: (entry) => path !== "." || ![".runtime", ".context", "input"].includes(relative(source, entry).split(/[\\/]/)[0]!),
      });
      await writeJson(join(recovery, "failure.json"), { ...failure, collected: true });
    }
    return omitted;
  } catch (error) {
    if (!failure || !recovery) throw error;
    const collectionError = errorMessage(error);
    await writeJson(join(recovery, "failure.json"), { ...failure, collected: false, collectionError });
    throw new UserError(`${failure.error}; partial output collection failed: ${collectionError}`);
  }
}
