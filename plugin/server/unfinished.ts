/**
 * The state of chats whose turn is not over, in a file of Auto's own. Paseo saves what a chat asks it
 * to only when a turn ends, so without this a restart of Paseo during a chat's first turn would leave
 * the chat without its model, and its next message would go to one that knows nothing of it. The file
 * holds the user's request, so only the user can read it, and a chat leaves it when its turn ends.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

/** A chat that was deleted never comes back for its state. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

export class Unfinished {
  private readonly chats = new Map<string, { at: number; state: unknown }>();
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {
    try {
      const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, { at: number; state: unknown }>;
      for (const [chat, entry] of Object.entries(saved)) if (Date.now() - entry.at < KEEP_MS) this.chats.set(chat, entry);
    } catch {
      // There is none yet, or it is damaged, which leaves only what Paseo saved.
    }
  }

  get(chat: string): unknown {
    return this.chats.get(chat)?.state;
  }

  /** Keeps a chat's state while `state` is given, and forgets the chat otherwise. */
  save(chat: string, state: unknown) {
    if (state === undefined && !this.chats.has(chat)) return;
    if (state === undefined) this.chats.delete(chat);
    else this.chats.set(chat, { at: Date.now(), state });
    const text = JSON.stringify(Object.fromEntries(this.chats));
    this.queue = this.queue.then(async () => {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      await writeFile(`${this.path}.new`, text, { mode: 0o600 });
      await rename(`${this.path}.new`, this.path);
    }).catch(() => undefined);
  }

  flush(): Promise<void> {
    return this.queue;
  }
}
